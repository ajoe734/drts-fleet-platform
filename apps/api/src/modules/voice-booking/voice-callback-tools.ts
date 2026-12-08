import { createHash } from "node:crypto";
import type {
  VoiceAgentToolCall,
  VoiceOperationReceiptView,
  VoiceToolExecutionResult,
} from "@drts/contracts";
import { ApiRequestError } from "../../common/api-envelope";
import { computePayloadHash } from "../../common/idempotency/canonical-json";
import type {
  VoiceCallbackToolPort,
  VoiceConfirmationEffectHandler,
  VoiceHandoffCoordinationPort,
  VoiceVerifiedExecutionContext,
} from "./voice-customer-service-ports";
import type {
  VoiceBookingRepository,
  VoiceIdentityGrantRecord,
} from "./voice-booking.repository";
import type { VoiceCallbackService } from "./voice-callback.service";
import type { VoiceContactService } from "./voice-contact.service";

/**
 * Parses `prepare_callback`'s free-text `callback_window` into a durable
 * `scheduledAt`/`dueAt` pair. VOICE-LLM-VERIFY-20261208 F08: the natural
 * window the caller agreed to must actually reach `voice.callback_task`
 * instead of being silently dropped. Only concrete, parseable timestamps
 * (a single instant, or an explicit `start..end` range) are converted; an
 * unparseable natural-language window (e.g. "今天下午三點後") is reported as
 * `null` rather than fabricating a time nobody confirmed.
 */
export function parseCallbackWindow(
  window: string,
  nowMs: number,
  defaultWindowMs = 30 * 60 * 1000,
): { scheduledAt: string | null; dueAt: string | null } {
  const trimmed = window.trim();
  const rangeParts = trimmed.split("..");
  if (rangeParts.length === 2) {
    const start = Date.parse(rangeParts[0]!.trim());
    const end = Date.parse(rangeParts[1]!.trim());
    if (Number.isFinite(start) && Number.isFinite(end) && end > start) {
      return {
        scheduledAt: new Date(start).toISOString(),
        dueAt: new Date(end).toISOString(),
      };
    }
  }
  const single = Date.parse(trimmed);
  if (Number.isFinite(single) && single > 0) {
    return {
      scheduledAt: new Date(single).toISOString(),
      dueAt: new Date(single + defaultWindowMs).toISOString(),
    };
  }
  return { scheduledAt: null, dueAt: null };
}

function deterministicRef(
  prefix: string,
  voiceSessionId: string,
  toolName: string,
  executionRef: string,
): string {
  const digest = createHash("sha256")
    .update(`${voiceSessionId}:${toolName}:${executionRef}`)
    .digest("hex")
    .slice(0, 12);
  return `${prefix}_${digest}`;
}

function ok(
  tool: VoiceToolExecutionResult["tool"],
  data: Record<string, unknown>,
  correlationRef: string,
  suggestedNextActions?: VoiceToolExecutionResult["suggested_next_actions"],
): VoiceToolExecutionResult {
  return {
    tool,
    outcome: "ok",
    data,
    correlation_ref: correlationRef,
    ...(suggestedNextActions ? { suggested_next_actions: suggestedNextActions } : {}),
  };
}

function rejected(
  tool: VoiceToolExecutionResult["tool"],
  errorCode: NonNullable<VoiceToolExecutionResult["error_code"]>,
  message: string,
  correlationRef: string,
): VoiceToolExecutionResult {
  return {
    tool,
    outcome: "rejected",
    error_code: errorCode,
    error_message: message,
    data: {},
    correlation_ref: correlationRef,
  };
}

export interface CreateVoiceCallbackToolPortOptions {
  readonly repository: Pick<
    VoiceBookingRepository,
    "listActiveIdentityGrants" | "createOrGetTaskIntent" | "createProposal"
  >;
  readonly contactService: Pick<
    VoiceContactService,
    "getEffectiveContactsDurable"
  >;
  readonly now?: () => number;
  readonly proposalTtlMs?: number;
}

/**
 * Implements the frozen `VoiceCallbackToolPort` (VCS-CONTRACT-001) for
 * `prepare_callback`. The verified `contact_ref` must already be backed by a
 * durable `callback_contact` identity grant (VCS-AUTH-001) -- this never
 * reads from a per-request/in-memory contact map (VOICE-LLM-VERIFY-20261208
 * F04). The proposal payload seals the *current* effective contact revision
 * and consent reference so a later recipient change between prepare and
 * confirm is detected (and rejected) at commit time instead of silently
 * retargeting an already-read-back destination.
 */
export function createVoiceCallbackToolPort(
  options: CreateVoiceCallbackToolPortOptions,
): VoiceCallbackToolPort {
  const nowFn = options.now ?? (() => Date.now());
  const proposalTtlMs = options.proposalTtlMs ?? 180_000;

  return {
    async prepareCallback(
      args: Extract<VoiceAgentToolCall, { name: "prepare_callback" }>["args"],
      ctx: VoiceVerifiedExecutionContext,
    ): Promise<VoiceToolExecutionResult> {
      const corr = ctx.trusted.executionRef;
      const voiceSessionId = ctx.trusted.voiceSessionId;

      const grants = await options.repository.listActiveIdentityGrants(
        voiceSessionId,
        "callback_contact",
      );
      const contactGrant: VoiceIdentityGrantRecord | undefined = grants.find(
        (g) => g.contactRef === args.contact_ref,
      );
      if (!contactGrant) {
        return rejected(
          "prepare_callback",
          "IDENTITY_REQUIRED",
          "A verified callback contact_ref is required before scheduling a callback.",
          corr,
        );
      }

      const effective = await options.contactService.getEffectiveContactsDurable(
        voiceSessionId,
      );
      if (
        !effective ||
        effective.callbackRecipientRevisionNumber == null ||
        !effective.callbackRecipientConsentRef
      ) {
        return rejected(
          "prepare_callback",
          "IDENTITY_REQUIRED",
          "Persist the callback recipient and explicit consent before scheduling a callback.",
          corr,
        );
      }

      const window = parseCallbackWindow(args.callback_window, nowFn());
      const taskRef =
        args.task_ref ??
        deterministicRef("task_cb", voiceSessionId, "prepare_callback", corr);
      const operationRef = deterministicRef(
        "op_cb",
        voiceSessionId,
        "prepare_callback",
        corr,
      );
      const proposalRef = deterministicRef(
        "prop_cb",
        voiceSessionId,
        "prepare_callback",
        corr,
      );
      const replaceNote = args.replace_handoff_ref
        ? "，並取消目前專員排隊等候"
        : "";
      const authoritativeReadback = `請確認安排回撥至 ${contactGrant.maskedDestination ?? "已驗證聯絡方式"}，時段 ${args.callback_window}${replaceNote}。確認後才會建立回撥工作。`;
      const payload = {
        contactRef: args.contact_ref,
        contactRevisionNumber: effective.callbackRecipientRevisionNumber,
        consentRef: effective.callbackRecipientConsentRef,
        maskedDestination: contactGrant.maskedDestination,
        resourceScopeId: ctx.trusted.resourceScopeId,
        callbackWindow: args.callback_window,
        scheduledAt: window.scheduledAt,
        dueAt: window.dueAt,
        pendingGoal: args.pending_goal,
        replaceHandoffRef: args.replace_handoff_ref ?? null,
      };
      const expiresAt = new Date(nowFn() + proposalTtlMs).toISOString();

      const intent = await options.repository.createOrGetTaskIntent({
        voiceSessionId,
        taskRef,
        operationRef,
        action: "schedule_callback",
        effect: "schedule_callback",
        targetResourceType: "callback",
      });
      const proposal = await options.repository.createProposal({
        proposalRef,
        voiceSessionId,
        intentId: intent.intentId,
        taskRef,
        operationRef,
        proposalVersion: 1,
        effect: "schedule_callback",
        resourceRefs: args.replace_handoff_ref ? [args.replace_handoff_ref] : [],
        payload,
        payloadHash: computePayloadHash(payload),
        resourceVersions: {},
        policyVersion: "callback-v1",
        identityGrantRef: contactGrant.grantRef,
        locationEvidenceRefs: [],
        authoritativeReadback,
        readbackVersion: "v1",
        confirmationPurpose: "schedule_callback",
        expiresAt,
      });

      return ok(
        "prepare_callback",
        {
          task_ref: taskRef,
          operation_ref: operationRef,
          proposal_ref: proposal.proposalRef,
          effect: "schedule_callback",
          authoritative_readback: authoritativeReadback,
          expires_at: expiresAt,
        },
        corr,
        ["present_confirmation"],
      );
    },
  };
}

export interface CreateVoiceCallbackEffectHandlerOptions {
  readonly callbackService: Pick<VoiceCallbackService, "createCallbackDurable">;
  readonly repository: Pick<VoiceBookingRepository, "findProposalByRef">;
  readonly handoffPort?: Pick<
    VoiceHandoffCoordinationPort,
    "replaceOpenHandoffForCallback"
  >;
}

/**
 * Implements the `schedule_callback` `VoiceConfirmationEffectHandler`.
 *
 * VOICE-LLM-VERIFY-20261208 F08 fix: the waiting handoff this callback
 * replaces is cancelled only *after* the callback itself is durably
 * persisted (`createCallbackDurable`), never before. If callback creation
 * fails (consent/contact revision conflict, DB outage, etc.) the handoff is
 * never touched -- the caller can safely retry with nothing lost. If the
 * callback is created but the handoff replacement loses a concurrent
 * takeover race (`replaced: false`), the callback remains durably booked
 * and that single, recoverable outcome is reported via `pendingReason`
 * instead of leaving the operation's effect ambiguous.
 */
export function createVoiceCallbackEffectHandler(
  options: CreateVoiceCallbackEffectHandlerOptions,
): VoiceConfirmationEffectHandler {
  return {
    effect: "schedule_callback",

    async executeConfirmedEffect(input): Promise<VoiceOperationReceiptView> {
      // `input.proposal` is the frozen `PreparedProposal` contract, which
      // carries only `payloadHash` across the tool-execution gateway
      // boundary -- the raw domain payload `prepareCallback` sealed
      // (contact revision, consent ref, parsed window) is this domain's own
      // stored record, re-read here by `proposalRef`.
      const stored = await options.repository.findProposalByRef(
        input.proposal.proposalRef,
      );
      if (!stored || stored.payloadHash !== input.proposal.payloadHash) {
        throw new ApiRequestError(
          409,
          "VOICE_ACTION_PAYLOAD_CONFLICT",
          "Callback proposal payload could not be re-verified at confirmation time.",
        );
      }
      const payload = stored.payload as {
        contactRevisionNumber?: unknown;
        consentRef?: unknown;
        reason?: unknown;
        pendingGoal?: unknown;
        scheduledAt?: unknown;
        dueAt?: unknown;
        resourceScopeId?: unknown;
        replaceHandoffRef?: unknown;
      };
      const contactRevisionNumber =
        typeof payload.contactRevisionNumber === "number"
          ? payload.contactRevisionNumber
          : undefined;
      const consentRef =
        typeof payload.consentRef === "string" ? payload.consentRef : undefined;
      if (contactRevisionNumber === undefined || !consentRef) {
        throw new ApiRequestError(
          409,
          "CALLBACK_CONTACT_CONSENT_REQUIRED",
          "Persist the callback recipient and explicit consent before creating a callback.",
        );
      }
      const scheduledAt =
        typeof payload.scheduledAt === "string" ? payload.scheduledAt : null;
      const dueAt = typeof payload.dueAt === "string" ? payload.dueAt : null;
      const resourceScopeId =
        typeof payload.resourceScopeId === "string"
          ? payload.resourceScopeId
          : null;
      const reason =
        typeof payload.pendingGoal === "string" && payload.pendingGoal.trim()
          ? payload.pendingGoal
          : "voice_callback";
      const actionKey = `${input.voiceSessionId}:create_callback:${input.proposal.operationRef}`;

      // 1. Durable create FIRST. Nothing downstream of this point can leave
      // a cancelled handoff with no persisted callback to replace it.
      const created = await options.callbackService.createCallbackDurable({
        voiceSessionId: input.voiceSessionId,
        resourceScopeId,
        actionKey,
        consentRef,
        contactRevisionNumber,
        reason,
        scheduledAt,
        dueAt,
      });

      // 2. Only now attempt to retire the waiting handoff, referencing the
      // callback that was just durably created.
      const replaceHandoffRef =
        typeof payload.replaceHandoffRef === "string" &&
        payload.replaceHandoffRef
          ? payload.replaceHandoffRef
          : null;
      let pendingReason: string | null = null;
      if (replaceHandoffRef) {
        if (!options.handoffPort) {
          pendingReason = "handoff_replacement_unavailable";
        } else {
          const replacement =
            await options.handoffPort.replaceOpenHandoffForCallback({
              voiceSessionId: input.voiceSessionId,
              handoffRef: replaceHandoffRef,
              callbackRef: created.task.taskId,
              expectedLeaseEpoch: input.slot.leaseEpoch,
            });
          if (!replacement.replaced) {
            pendingReason = `handoff_not_replaced:${replacement.reason ?? replacement.status}`;
          }
        }
      }

      return {
        operationRef: input.proposal.operationRef,
        taskRef: input.proposal.taskRef,
        actionKey,
        effect: "schedule_callback",
        state: "succeeded",
        receiptVersion: 1,
        resourceType: "callback",
        resourceRef: created.task.taskId,
        pendingReason,
        rejectionCode: null,
        updatedAt: new Date().toISOString(),
      };
    },
  };
}
