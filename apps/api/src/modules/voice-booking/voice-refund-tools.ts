import { createHash } from "node:crypto";
import type {
  VoiceAgentToolCall,
  VoiceOperationReceiptView,
  VoiceProposalEffect,
  VoiceToolExecutionResult,
} from "@drts/contracts";
import { ApiRequestError } from "../../common/api-envelope";
import { computePayloadHash } from "../../common/idempotency/canonical-json";
import type {
  VoiceConfirmationEffectHandler,
  VoiceRefundToolPort,
  VoiceVerifiedExecutionContext,
} from "./voice-customer-service-ports";
import type {
  VoiceBookingRepository,
  VoiceIdentityGrantRecord,
} from "./voice-booking.repository";
import type { PaymentRefundService } from "../passenger-app/payment/payment-refund.service";

/**
 * VOICE-LLM-VERIFY-20261208 F11: a `refund_access` identity grant is the
 * *only* authority that may route a voice session to `execute_policy_refund`.
 * It must be unrevoked, unexpired, and scoped to the booking being refunded
 * at the moment it is used -- never a synthetic `call-bound:<session>`
 * placeholder minted because no real grant exists.
 */
function isRefundGrantAuthorizedForOrder(
  grant: Pick<
    VoiceIdentityGrantRecord,
    "revokedAt" | "expiresAt" | "allowedResourceRefs"
  >,
  bookingRef: string,
): boolean {
  if (grant.revokedAt) return false;
  if (grant.expiresAt && Date.parse(grant.expiresAt) <= Date.now()) {
    return false;
  }
  if (Array.isArray(grant.allowedResourceRefs)) {
    return grant.allowedResourceRefs.includes(bookingRef);
  }
  return true;
}

/**
 * Reads the authoritative, currently-configured auto-refund policy ceiling
 * for a voice session. Never a constant baked into this module and never the
 * value cached on a previously prepared proposal -- `prepareRefund` and the
 * `execute_policy_refund` effect handler each call this fresh so a policy
 * change between preview and commit is observed rather than silently
 * honoured from stale payload.
 */
export type RefundPolicyMaxResolver = (
  voiceSessionId: string,
) => number | Promise<number>;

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
    ...(suggestedNextActions
      ? { suggested_next_actions: suggestedNextActions }
      : {}),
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

export interface CreateVoiceRefundToolPortOptions {
  readonly repository: Pick<
    VoiceBookingRepository,
    "listActiveIdentityGrants" | "createOrGetTaskIntent" | "createProposal"
  >;
  readonly paymentRefund: Pick<
    PaymentRefundService,
    "evaluateVoiceRefundEligibility"
  >;
  readonly resolveAutoRefundPolicyMaxMinor: RefundPolicyMaxResolver;
  readonly now?: () => number;
  readonly proposalTtlMs?: number;
}

/**
 * Implements the frozen `VoiceRefundToolPort` (VCS-CONTRACT-001) for
 * `prepare_refund`.
 *
 * VOICE-LLM-VERIFY-20261208 F11 / VA-S01: identity is checked *before* any
 * payment detail is evaluated or disclosed. A caller who is merely
 * order-accessible (e.g. a verified `booking_access` grant, or ANI/callback
 * destination alone) must not learn the original payment status, captured
 * amount, or refund eligibility reason without first holding an active
 * `refund_access` grant scoped to that booking. Order-level accessibility
 * (`ctx`/gateway-level ACL) is a precondition the caller is expected to have
 * already enforced; this port adds the stronger, refund-specific identity
 * gate on top of it.
 *
 * `eligible_auto` and `review_required` are routed to two different,
 * never-conflated `VoiceProposalEffect`s (`execute_policy_refund` vs.
 * `submit_refund_review`) so a review submission can never be read back by
 * a caller as a completed refund.
 */
export function createVoiceRefundToolPort(
  options: CreateVoiceRefundToolPortOptions,
): VoiceRefundToolPort {
  const nowFn = options.now ?? (() => Date.now());
  const proposalTtlMs = options.proposalTtlMs ?? 180_000;

  return {
    async prepareRefund(
      args: Extract<VoiceAgentToolCall, { name: "prepare_refund" }>["args"],
      ctx: VoiceVerifiedExecutionContext,
    ): Promise<VoiceToolExecutionResult> {
      const corr = ctx.trusted.executionRef;
      const voiceSessionId = ctx.trusted.voiceSessionId;

      const grants = await options.repository.listActiveIdentityGrants(
        voiceSessionId,
        "refund_access",
      );
      const activeGrant = grants.find((g) =>
        isRefundGrantAuthorizedForOrder(g, args.booking_ref),
      );
      if (!activeGrant) {
        return rejected(
          "prepare_refund",
          "IDENTITY_REQUIRED",
          "An active refund_access identity grant covering this booking is required.",
          corr,
        );
      }

      const policyAutoMaxMinor = await options.resolveAutoRefundPolicyMaxMinor(
        voiceSessionId,
      );
      const eligibility =
        await options.paymentRefund.evaluateVoiceRefundEligibility({
          orderId: args.booking_ref,
          ...(args.requested_amount_minor !== undefined
            ? { requestedAmountMinor: args.requested_amount_minor }
            : {}),
          policyAutoMaxMinor,
        });

      if (eligibility.eligibility === "ineligible") {
        return rejected(
          "prepare_refund",
          "REFUND_NOT_ELIGIBLE",
          eligibility.reason,
          corr,
        );
      }

      const effect: VoiceProposalEffect =
        eligibility.eligibility === "eligible_auto"
          ? "execute_policy_refund"
          : "submit_refund_review";
      const taskRef =
        args.task_ref ??
        deterministicRef("task_refund", voiceSessionId, "prepare_refund", corr);
      const operationRef = deterministicRef(
        "op_refund",
        voiceSessionId,
        "prepare_refund",
        corr,
      );
      const proposalRef = deterministicRef(
        "prop_refund",
        voiceSessionId,
        "prepare_refund",
        corr,
      );
      const authoritativeReadback =
        effect === "execute_policy_refund"
          ? `此筆訂單符合自動退款條件，金額 ${eligibility.refundableAmountMinor} 元將退回原付款方式，請問確認執行嗎？`
          : `此筆退款申請需要提交人工審核（${eligibility.reason}），確認後我會為您送出審核申請，審核結果出來前尚未退款。`;
      const payload = {
        bookingRef: args.booking_ref,
        reason: args.reason,
        requestedAmountMinor: args.requested_amount_minor ?? null,
        refundableAmountMinor: eligibility.refundableAmountMinor,
        policyAutoMaxMinor,
        grantRef: activeGrant.grantRef,
      };
      const expiresAt = new Date(nowFn() + proposalTtlMs).toISOString();

      const intent = await options.repository.createOrGetTaskIntent({
        voiceSessionId,
        taskRef,
        operationRef,
        action: effect,
        effect,
        targetResourceType: "refund",
        targetResourceRef: args.booking_ref,
      });
      const proposal = await options.repository.createProposal({
        proposalRef,
        voiceSessionId,
        intentId: intent.intentId,
        taskRef,
        operationRef,
        proposalVersion: 1,
        effect,
        resourceRefs: [args.booking_ref],
        payload,
        payloadHash: computePayloadHash(payload),
        resourceVersions: {},
        policyVersion: `refund-policy-v1:auto-${policyAutoMaxMinor}`,
        identityGrantRef: activeGrant.grantRef,
        locationEvidenceRefs: [],
        amountMinor: eligibility.refundableAmountMinor,
        currency: eligibility.currency,
        amountBasis: effect === "execute_policy_refund" ? "fixed" : "estimate",
        authoritativeReadback,
        readbackVersion: "v1",
        confirmationPurpose: effect,
        expiresAt,
      });

      return ok(
        "prepare_refund",
        {
          task_ref: taskRef,
          operation_ref: operationRef,
          proposal_ref: proposal.proposalRef,
          eligibility: eligibility.eligibility,
          effect,
          amount_minor: eligibility.refundableAmountMinor,
          currency: eligibility.currency,
          authoritative_readback: authoritativeReadback,
          expires_at: expiresAt,
        },
        corr,
        ["present_confirmation"],
      );
    },
  };
}

export interface CreateVoiceRefundAutoEffectHandlerOptions {
  readonly repository: Pick<
    VoiceBookingRepository,
    "listActiveIdentityGrants" | "findProposalByRef"
  >;
  readonly paymentRefund: Pick<
    PaymentRefundService,
    "executeVoicePolicyRefund"
  >;
  readonly resolveAutoRefundPolicyMaxMinor: RefundPolicyMaxResolver;
}

/**
 * Implements the `execute_policy_refund` `VoiceConfirmationEffectHandler`.
 *
 * VOICE-LLM-VERIFY-20261208 F11 fix, as a dedicated/testable module: the
 * `refund_access` grant and the auto-refund policy maximum are BOTH
 * re-verified fresh at commit time against their live authoritative
 * sources, never read back from the (necessarily stale-by-the-time-of-
 * confirmation) proposal payload. A grant revoked, expired, or narrowed to
 * a different booking between `prepare_refund` and confirmation fails
 * closed with `IDENTITY_REQUIRED`; a policy value that tightened or a
 * captured amount that changed fails closed inside
 * `PaymentRefundService.executeVoicePolicyRefund`'s own locked re-check
 * (VA-C09). This handler never accepts or forwards a platform_admin
 * identity -- it only ever carries a voice-session-scoped `grantRef`.
 */
export function createVoiceRefundAutoEffectHandler(
  options: CreateVoiceRefundAutoEffectHandlerOptions,
): VoiceConfirmationEffectHandler {
  return {
    effect: "execute_policy_refund",

    async executeConfirmedEffect(input): Promise<VoiceOperationReceiptView> {
      const stored = await options.repository.findProposalByRef(
        input.proposal.proposalRef,
      );
      if (!stored || stored.payloadHash !== input.proposal.payloadHash) {
        throw new ApiRequestError(
          409,
          "VOICE_ACTION_PAYLOAD_CONFLICT",
          "Refund proposal payload could not be re-verified at confirmation time.",
        );
      }
      const payload = stored.payload as {
        bookingRef?: unknown;
        reason?: unknown;
        grantRef?: unknown;
      };
      const bookingRef =
        typeof payload.bookingRef === "string" ? payload.bookingRef : null;
      const reason = typeof payload.reason === "string" ? payload.reason : null;
      const expectedGrantRef =
        typeof payload.grantRef === "string" ? payload.grantRef : null;
      if (!bookingRef || !reason || !expectedGrantRef) {
        throw new ApiRequestError(
          409,
          "REFUND_NOT_ELIGIBLE",
          "Refund proposal is missing required scoped fields.",
        );
      }

      // Re-verify the refund identity grant. Never fall back to a synthetic
      // call-bound grant if none is currently active.
      const grants = await options.repository.listActiveIdentityGrants(
        input.voiceSessionId,
        "refund_access",
      );
      const currentGrant = grants.find(
        (g) =>
          g.grantRef === expectedGrantRef &&
          isRefundGrantAuthorizedForOrder(g, bookingRef),
      );
      if (!currentGrant) {
        throw new ApiRequestError(
          403,
          "IDENTITY_REQUIRED",
          "Refund identity grant is missing, revoked, expired, or not authorized for this booking.",
        );
      }

      // Re-read the authoritative policy ceiling fresh; the prepared
      // proposal's cached `policyAutoMaxMinor` is informational only.
      const authoritativePolicyMax =
        await options.resolveAutoRefundPolicyMaxMinor(input.voiceSessionId);

      const refunded = await options.paymentRefund.executeVoicePolicyRefund({
        voiceSessionId: input.voiceSessionId,
        grantRef: currentGrant.grantRef,
        orderId: bookingRef,
        reason,
        policyAutoMaxMinor: authoritativePolicyMax,
      });

      return {
        operationRef: input.proposal.operationRef,
        taskRef: input.proposal.taskRef,
        actionKey: `${input.voiceSessionId}:execute_policy_refund:${input.proposal.operationRef}`,
        effect: "execute_policy_refund",
        state: "succeeded",
        receiptVersion: 1,
        resourceType: "refund",
        resourceRef: refunded.refundId,
        pendingReason: null,
        rejectionCode: null,
        updatedAt: new Date().toISOString(),
      };
    },
  };
}
