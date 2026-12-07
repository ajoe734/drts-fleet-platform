import {
  VOICE_AGENT_TOOL_REGISTRY,
  voiceToolExecutionRequestSchema,
  voiceToolExecutionResultSchema,
  type TrustedExecutionContext,
  type VoiceAgentToolCall,
  type VoiceCapabilityTokenClaims,
  type VoiceToolExecutionResult,
} from "@drts/contracts";
import { VoiceCapabilityGuard } from "../../common/auth/voice-capability.guard";
import { assertVoiceCapabilityScope } from "../../common/auth/voice-capability.service";
import { VoiceBookingRepository } from "./voice-booking.repository";
import { VoiceBookingAuthorizationService } from "./voice-booking-authorization.service";

/**
 * Trusted domain ports for all 19 canonical voice tools. Must revalidate scope,
 * ownership, versions, and transactional barriers at the domain boundary.
 */
export interface VoiceToolDomainPorts {
  executeToolCall(
    toolCall: VoiceAgentToolCall,
    context: {
      claims: VoiceCapabilityTokenClaims;
      trustedContext: TrustedExecutionContext;
      authorizedOrderIds: string[];
      verifiedCallScope?: {
        lineBindingId: string;
        resourceScope: {
          brandId: string;
          runtimeMapping: Record<string, unknown>;
        };
      } | null;
      signal: AbortSignal;
    },
  ): Promise<VoiceToolExecutionResult>;
}

/**
 * Single authoritative tool execution gateway (`POST /callcenter/voice/sessions/:sessionId/tool-executions`).
 *
 * Replaces the legacy `voiceDialogueOutputSchema` batch loop and all
 * intent-to-handoff override maps. The LLM decides which tool to call;
 * this gateway verifies capability claims, session ownership, leaseEpoch,
 * and `handoff_wait` mode constraints, then delegates to `VoiceToolDomainPorts`.
 */
export class VoiceToolGatewayService {
  constructor(
    private readonly guard: VoiceCapabilityGuard,
    private readonly repository: VoiceBookingRepository,
    private readonly authorization: VoiceBookingAuthorizationService,
    private readonly ports: VoiceToolDomainPorts,
    private readonly turn: {
      headers: Record<string, string | string[] | undefined>;
      deadline: number;
      signal: AbortSignal;
    },
  ) {}

  async executeToolCall(raw: unknown): Promise<VoiceToolExecutionResult> {
    const parsed = voiceToolExecutionRequestSchema.parse(raw);
    const { toolCall, trustedContext } = parsed;
    const spec = VOICE_AGENT_TOOL_REGISTRY[toolCall.name];

    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let cancel = () => {};
    try {
      const remaining = this.turn.deadline - Date.now();
      if (!Number.isFinite(remaining) || remaining <= 0 || remaining > 30_000) {
        throw new Error("voice_deadline_invalid");
      }
      const cancelled = new Promise<never>((_, reject) => {
        cancel = () => {
          controller.abort();
          reject(new Error("voice_aborted"));
        };
        this.turn.signal.addEventListener("abort", cancel, { once: true });
        timer = setTimeout(cancel, remaining);
      });
      if (this.turn.signal.aborted) cancel();

      return await Promise.race([
        cancelled,
        (async () => {
          const { claims, verifiedCallScope, session } =
            await this.assertCurrent(toolCall, trustedContext);

          // Enforce handoff_wait boundaries: only allowed read/handoff/callback
          // tools may run while waiting for a human agent.
          const mode =
            session.conversationMode ??
            (session.dialogState === "handoff_wait"
              ? "handoff_wait"
              : session.dialogState === "human_controlled"
                ? "human"
                : session.dialogState === "connecting"
                  ? "connecting"
                  : "active");

          if (mode === "connecting" || mode === "human") {
            return voiceToolExecutionResultSchema.parse({
              tool: toolCall.name,
              outcome: "rejected",
              error_code: "OWNER_CHANGED",
              error_message:
                "Session is currently connecting or controlled by a human agent.",
              data: { conversation_mode: mode },
              correlation_ref: trustedContext.executionRef,
            });
          }

          if (mode === "handoff_wait") {
            if (!spec.allowedInHandoffWait) {
              return voiceToolExecutionResultSchema.parse({
                tool: toolCall.name,
                outcome: "rejected",
                error_code: "HANDOFF_WAIT_ACTIVE",
                error_message:
                  "New bookings, changes, cancellations, cases, or refunds are blocked while waiting for a human agent. Call cancel_handoff first to resume AI service.",
                data: { conversation_mode: mode },
                suggested_next_actions: [
                  "get_handoff_status",
                  "cancel_handoff",
                  "prepare_callback",
                ],
                correlation_ref: trustedContext.executionRef,
              });
            }
            if (
              toolCall.name === "begin_identity_verification" &&
              toolCall.args.purpose !== "callback_contact"
            ) {
              return voiceToolExecutionResultSchema.parse({
                tool: toolCall.name,
                outcome: "rejected",
                error_code: "HANDOFF_WAIT_ACTIVE",
                error_message:
                  "Only callback_contact verification is permitted while waiting for handoff.",
                data: { conversation_mode: mode },
                correlation_ref: trustedContext.executionRef,
              });
            }
          }

          const authorizedOrderIds =
            typeof this.authorization.listAuthorizedOrderIds === "function"
              ? await this.authorization.listAuthorizedOrderIds(
                  claims.voiceSessionId,
                  claims.resourceScopeId,
                )
              : [];

          const result = await this.ports.executeToolCall(toolCall, {
            claims,
            trustedContext,
            authorizedOrderIds,
            verifiedCallScope,
            signal: controller.signal,
          });
          return voiceToolExecutionResultSchema.parse(result);
        })(),
      ]);
    } finally {
      clearTimeout(timer);
      this.turn.signal.removeEventListener("abort", cancel);
    }
  }

  private async assertCurrent(
    toolCall: VoiceAgentToolCall,
    trustedContext: TrustedExecutionContext,
  ) {
    const claims = await this.guard.authenticate(this.turn.headers);
    if (claims.voiceSessionId !== trustedContext.voiceSessionId) {
      throw new Error("voice_session_mismatch");
    }
    if (claims.resourceScopeId !== trustedContext.resourceScopeId) {
      throw new Error("voice_scope_mismatch");
    }
    const spec = VOICE_AGENT_TOOL_REGISTRY[toolCall.name];
    if (spec.executionMode === "handoff") {
      assertVoiceCapabilityScope(claims, "handoff_request");
    } else if (toolCall.name === "search_service_knowledge") {
      assertVoiceCapabilityScope(claims, "knowledge_search");
    } else if (toolCall.name === "resolve_location") {
      assertVoiceCapabilityScope(claims, "address_resolve");
    } else if (
      toolCall.name === "list_bookings" ||
      toolCall.name === "get_booking" ||
      toolCall.name === "get_operation_status"
    ) {
      assertVoiceCapabilityScope(claims, "order_read_bound");
    } else {
      assertVoiceCapabilityScope(claims, "session_execute");
    }

    const session = await this.repository.findSessionById(
      claims.voiceSessionId,
    );
    if (
      !session ||
      session.resourceScopeId !== claims.resourceScopeId ||
      session.routeProfileVersion !== claims.routeProfileVersion ||
      session.leaseEpoch !== claims.leaseEpoch ||
      session.dialogState === "closed"
    ) {
      throw new Error("voice_session_not_owner");
    }
    if (session.controlOwner !== "ai") {
      throw new Error("voice_session_not_owner");
    }

    const resourceScope = await this.repository.findResourceScopeById(
      session.resourceScopeId,
    );
    if (!resourceScope || resourceScope.status !== "active") {
      throw new Error("voice_scope_denied");
    }

    return {
      claims,
      session,
      verifiedCallScope: {
        lineBindingId: session.lineBindingId,
        resourceScope: {
          brandId: resourceScope.brandId,
          runtimeMapping: resourceScope.runtimeMapping,
        },
      },
    };
  }
}
