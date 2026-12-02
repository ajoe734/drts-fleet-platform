import {
  voiceToolResultSchemas,
  voiceDialogueOutputSchema,
  type VoiceCapabilityTokenClaims,
  type VoiceToolProposal,
} from "@drts/contracts";
import { VoiceCapabilityGuard } from "../../common/auth/voice-capability.guard";
import { assertVoiceCapabilityScope } from "../../common/auth/voice-capability.service";
import { VoiceBookingRepository } from "./voice-booking.repository";
import { VoiceBookingAuthorizationService } from "./voice-booking-authorization.service";
import type { VoiceOperationPolicyService } from "./voice-operation-policy.service";

/** Trusted domain adapters must revalidate scope, service area, draft freshness
 * and CAS control ownership at their read/transaction boundary. No generic
 * HTTP, mutation, price or driver-selection port is available to the model. */
export interface VoiceToolDomainPorts {
  execute(
    proposal: VoiceToolProposal,
    context: {
      claims: VoiceCapabilityTokenClaims;
      inputEpoch: number;
      boundOrderId: string | null;
      /** The session/resourceScope `assertCurrent` just reverified against
       * durable state, immediately before this call -- the only trusted
       * source for deriving a passenger knowledge scope (UV-RAG-002; SD
       * docs/02-architecture/voice-rag-and-dialogue-governance-20261130.md
       * §4 step 1). Optional so other tool handlers and existing test
       * fixtures that never touch it are unaffected; a port must treat a
       * missing value as an incomplete/unknown scope, never substitute a
       * caller-supplied fallback. */
      verifiedCallScope?: {
        lineBindingId: string;
        resourceScope: {
          brandId: string;
          runtimeMapping: Record<string, unknown>;
        };
      } | null;
      signal: AbortSignal;
    },
  ): Promise<unknown>;
}

/** One instance per admitted turn; retries share this instance and budget.
 * Not registered until real domain ports are supplied: there is no mock
 * production fallback or endpoint accepting caller-supplied claims. */
export class VoiceToolGatewayService {
  private used = 0;
  private running = false;
  private stopped = false;

  constructor(
    private readonly guard: VoiceCapabilityGuard,
    private readonly repository: VoiceBookingRepository,
    private readonly authorization: VoiceBookingAuthorizationService,
    private readonly ports: VoiceToolDomainPorts,
    private readonly turn: {
      headers: Record<string, string | string[] | undefined>;
      inputEpoch: number;
      deadline: number;
      signal: AbortSignal;
    },
    private readonly policy?: VoiceOperationPolicyService,
  ) {}

  async execute(raw: unknown): Promise<unknown[]> {
    if (this.running || this.stopped) throw new Error("voice_tool_turn_closed");
    const output = voiceDialogueOutputSchema.parse(raw);
    const handoffReasons: Record<string, string> = {
      human: "customer_requested",
      complaint: "customer_requested",
      lost_property: "customer_requested",
      emergency: "urgent_safety",
      cancel: "service_unsupported",
      amend: "service_unsupported",
      reservation: "service_unsupported",
    };
    const reason = handoffReasons[output.intent];
    const requestedHandoff = output.tools.find(
      (tool) => tool.name === "request_handoff",
    );
    const proposals: VoiceToolProposal[] =
      reason || requestedHandoff || output.terminal === "handoff"
        ? [
            {
              name: "request_handoff",
              args: {
                reason: (reason ??
                  requestedHandoff?.args.reason ??
                  "customer_requested") as
                  | "customer_requested"
                  | "urgent_safety"
                  | "service_unsupported",
              },
            },
          ]
        : output.tools;
    if (this.used + proposals.length > 3)
      throw new Error("voice_tool_budget_exceeded");
    this.used += proposals.length;
    this.running = true;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let cancel = () => {};
    try {
      const remaining = this.turn.deadline - Date.now();
      if (!Number.isFinite(remaining) || remaining <= 0 || remaining > 30_000)
        throw new Error("voice_deadline_invalid");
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
          const collected: unknown[] = [];
          for (const proposal of proposals) {
            controller.signal.throwIfAborted();
            const claims = await this.guard.authenticate(this.turn.headers);
            const assertCurrent = async () => {
              controller.signal.throwIfAborted();
              const session = await this.repository.findSessionById(
                claims.voiceSessionId,
              );
              if (
                !session ||
                session.resourceScopeId !== claims.resourceScopeId ||
                session.routeProfileVersion !== claims.routeProfileVersion ||
                session.leaseEpoch !== claims.leaseEpoch ||
                session.inputEpoch !== this.turn.inputEpoch ||
                session.controlOwner !== "ai" ||
                session.dialogState === "closed"
              )
                throw new Error("voice_tool_stale_session");
              const scope = await this.repository.findResourceScopeById(
                claims.resourceScopeId,
              );
              if (!scope || scope.status !== "active")
                throw new Error("voice_tool_scope_revoked");
              controller.signal.throwIfAborted();
              return { session, scope };
            };
            await assertCurrent();
            if (this.policy) {
              if (proposal.name === "resolve_location") {
                this.policy.assertCapabilityEnabled("order_create");
              } else if (proposal.name === "get_bound_booking_status") {
                this.policy.assertCapabilityEnabled("order_query");
              }
            }
            assertVoiceCapabilityScope(claims, "session_execute");
            assertVoiceCapabilityScope(
              claims,
              proposal.name === "resolve_location"
                ? "address_resolve"
                : proposal.name === "get_bound_booking_status"
                  ? "order_read_bound"
                  : proposal.name === "request_handoff"
                    ? "handoff_request"
                    : proposal.name === "search_service_knowledge"
                      ? "knowledge_search"
                      : "session_execute",
            );
            const bound =
              proposal.name === "get_bound_booking_status"
                ? await this.authorization.getBoundBookingStatus(claims)
                : null;
            const verified = await assertCurrent();
            const value =
              proposal.name === "get_bound_booking_status" && !bound
                ? null
                : await this.ports.execute(proposal, {
                    claims,
                    inputEpoch: this.turn.inputEpoch,
                    boundOrderId: bound?.orderId ?? null,
                    verifiedCallScope: {
                      lineBindingId: verified.session.lineBindingId,
                      resourceScope: {
                        brandId: verified.scope.brandId,
                        runtimeMapping: verified.scope.runtimeMapping,
                      },
                    },
                    signal: controller.signal,
                  });
            controller.signal.throwIfAborted();
            if (proposal.name !== "request_handoff") await assertCurrent();
            else this.stopped = true;
            const parsed = voiceToolResultSchemas[proposal.name].parse(value);
            if (
              proposal.name === "get_bound_booking_status" &&
              parsed &&
              "orderId" in parsed &&
              parsed.orderId !== bound?.orderId
            )
              throw new Error("voice_tool_order_mismatch");
            collected.push(parsed);
            if (this.stopped) break;
          }
          return collected;
        })(),
      ]);
    } catch (error) {
      this.stopped = true;
      throw error;
    } finally {
      clearTimeout(timer);
      this.turn.signal.removeEventListener("abort", cancel);
      controller.abort();
      this.running = false;
    }
  }
}
