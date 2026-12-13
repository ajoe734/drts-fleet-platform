import { createHash } from "node:crypto";
import type {
  BookingRequirements,
  OwnedOrderRecord,
  VoiceAgentToolCall,
  VoiceOperationReceiptView,
  VoiceToolErrorCode,
  VoiceToolExecutionResult,
} from "@drts/contracts";
import { isRebook, isReplacementTask } from "./voice-rebook-preflight";
import { ApiRequestError } from "../../common/api-envelope";
import { computePayloadHash } from "../../common/idempotency/canonical-json";
import type {
  VoiceBookingChangeToolPort,
  VoiceConfirmationEffectHandler,
  VoiceVerifiedExecutionContext,
} from "./voice-customer-service-ports";
import type { VoiceBookingRepository } from "./voice-booking.repository";

/**
 * VCS-CHANGE-001: `prepare_booking_change` / `prepare_booking_cancellation`
 * and their `change_booking` / `cancel_booking` confirmed effects.
 *
 * Audit `VOICE-LLM-VERIFY-20261208` F09 findings this closes:
 * - `change_booking` must persist every typed diff field the contract
 *   accepts (luggage, wheelchair/child-seat capabilities, pickup point), not
 *   just passenger count / address / timing / notes -- an accepted field
 *   that never reaches dispatch conditions is a silent lie to the caller.
 * - An unknown cancellation fee must never be reported as free; absence of
 *   a known fee is reported as `fee_known: false`, not defaulted to `0`.
 * - `cancel_booking` must re-validate the order's aggregate version *and*
 *   the fee/cancelability snapshot the caller actually confirmed, rejecting
 *   with `ORDER_VERSION_CHANGED` on any drift between preview and commit
 *   instead of committing a cancellation against conditions nobody agreed
 *   to anymore.
 *
 * Both effects commit through `OwnedMobilityService.commitVoiceOrderMutation`
 * / `cancelOwnedOrder` (the same CAS/lock/compensation transaction ORDERCORE
 * already enforces for every other order mutator) -- this module never
 * mutates `OwnedOrderRecord` outside that seam and never cancels an order as
 * a hidden side effect of a change; `prepare_booking_change` only ever
 * produces a single `change_booking` effect against the existing order.
 *
 * No in-memory `mockActiveOrders` table, no hardcoded cancellation fee, and
 * no fixed-category auto-handoff remain anywhere in this module or its
 * callers as of VOICE-LLM-REDESIGN-20261207 (verified by repo-wide grep);
 * `cancellationFeeMinor` itself is read from `OwnedOrderRecord` only when a
 * caller-supplied test fixture sets it -- the production domain model does
 * not yet carry a cancellation-fee field, so real calls currently resolve
 * `fee_known: false` honestly rather than fabricate a number. Wiring a real
 * fee source into `OwnedOrderRecord`/`OwnedMobilityService` is outside this
 * task's write scope and is tracked as a limitation, not simulated here.
 *
 * Like `voice-booking-query-tools.ts` (VCS-QUERY-001) and
 * `voice-callback-tools.ts` (VCS-CALLBACK-001), this module implements the
 * frozen `VoiceBookingChangeToolPort` / `VoiceConfirmationEffectHandler`
 * contracts (VCS-CONTRACT-001) standalone; wiring it into the single
 * `/tool-executions` gateway (replacing the currently-active inline
 * `change_booking`/`cancel_booking` handling in `voice-domain-tool-ports.ts`)
 * is `VCS-COMPOSE-001`'s integration job, not this task's write scope.
 */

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
  tool: VoiceAgentToolCall["name"],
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
  tool: VoiceAgentToolCall["name"],
  errorCode: VoiceToolErrorCode,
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

interface CancelEvaluation {
  cancelable: boolean;
  feeMinor: number | null;
  feeKnown: boolean;
  policyNote: string;
}

/**
 * Self-contained copy of the cancel-window/fee evaluation already live in
 * `voice-domain-tool-ports.ts` (kept in sync by F09 regression tests in both
 * `change.test.ts` and `f05-f06-f08-f11-fixes.test.ts`). Duplicated here
 * rather than imported because `voice-domain-tool-ports.ts` is outside this
 * task's write scope; `VCS-COMPOSE-001` collapses both copies to one when it
 * wires this module into the gateway.
 */
function isOrderCancelableWindow(order: OwnedOrderRecord): CancelEvaluation {
  if (order.status === "cancelled" || order.status === "completed") {
    return {
      cancelable: false,
      feeMinor: 0,
      feeKnown: true,
      policyNote: `訂單狀態為 ${order.status}，無法再次取消。`,
    };
  }
  if (order.dispatchSemantics === "reservation" && order.cancelableUntil) {
    const deadlineMs = Date.parse(order.cancelableUntil);
    if (Number.isFinite(deadlineMs) && Date.now() > deadlineMs) {
      return {
        cancelable: false,
        feeMinor: 0,
        feeKnown: true,
        policyNote: `已超過可免費取消截止時間（${order.cancelableUntil}），須由客服協調。`,
      };
    }
  }
  const rawFee = (order as unknown as Record<string, unknown>)
    .cancellationFeeMinor;
  if (typeof rawFee === "number" && Number.isFinite(rawFee)) {
    const feeMinor = Math.max(0, Math.trunc(rawFee));
    return {
      cancelable: true,
      feeMinor,
      feeKnown: true,
      policyNote:
        feeMinor > 0
          ? `依該產品取消條款，取消費用為 ${feeMinor} 元。`
          : "依目前訂單階段與產品政策，本次取消免收手續費。",
    };
  }
  return {
    cancelable: true,
    feeMinor: null,
    feeKnown: false,
    policyNote:
      "尚未取得確定取消費用快照（費用依實際產品條款與派車階段為準，不能預先宣稱免費）。",
  };
}

function describeBookingChange(
  changes: Extract<
    VoiceAgentToolCall,
    { name: "prepare_booking_change" }
  >["args"]["changes"],
): string[] {
  const descriptions: string[] = [];
  if (changes.timing) {
    descriptions.push(
      changes.timing.mode === "scheduled"
        ? `乘車時間改為 ${changes.timing.pickup_at}`
        : "改為即時乘車",
    );
  }
  if (changes.passenger_count !== undefined) {
    descriptions.push(`乘客人數改為 ${changes.passenger_count} 位`);
  }
  if (changes.luggage_count !== undefined) {
    descriptions.push(`行李數改為 ${changes.luggage_count} 件`);
  }
  if (changes.luggage_size !== undefined) {
    descriptions.push(`行李尺寸改為 ${changes.luggage_size}`);
  }
  if (changes.required_capabilities !== undefined) {
    descriptions.push(
      `特殊需求改為 ${changes.required_capabilities.join("、") || "無"}`,
    );
  }
  if (changes.pickup_location_ref) {
    descriptions.push("更新上車地點");
  }
  if (changes.pickup_point_ref) {
    descriptions.push(`更新上車點 ${changes.pickup_point_ref}`);
  }
  if (changes.dropoff_location_ref) {
    descriptions.push("更新下車地點");
  }
  if (changes.passenger_instructions !== undefined) {
    descriptions.push("更新乘車備註");
  }
  return descriptions;
}

/**
 * `passenger_count` / `luggage_size` / `required_capabilities` live only
 * inside `OwnedOrderRecord.bookingRequirements` -- there is no top-level
 * fallback field for them (unlike `luggage_count`, which also lands in the
 * order's top-level `luggageCount`). `bookingRequirements` is optional on
 * `OwnedOrderRecord` (orders built without an initial requirements payload,
 * e.g. `buildAndPersistCallCenterOrder`, never get one). Synthesizing a
 * fresh `BookingRequirements` here is not safe either: the contract's
 * `bookingRequirementsSchema` is `.strict()` and also requires
 * `bookerContact`/`passengerContact`/`driverContactRole`/`policyVersion`/
 * `validationReference`, none of which this change flow resolves -- a
 * fabricated value would make `bookingRequirementFailures` fail closed with
 * `BOOKING_REQUIREMENTS_UNSUPPORTED` for every vehicle at dispatch time,
 * trading a silently dropped field for a silently stuck order. So an order
 * without an existing requirements baseline cannot honestly accept these
 * specific fields through voice change; report it as unavailable instead of
 * claiming success and dropping the field.
 */
function hasUnsafeBookingRequirementChanges(
  changes: Record<string, unknown>,
): boolean {
  return (
    typeof changes.passenger_count === "number" ||
    changes.luggage_size === "standard" ||
    changes.luggage_size === "oversized" ||
    Array.isArray(changes.required_capabilities)
  );
}

/** Read-only authorization boundary (VCS-AUTH-001), narrowed like QUERY's. */
export interface VoiceChangeAuthorizationReader {
  listAuthorizedOrderIds(
    voiceSessionId: string,
    resourceScopeId: string,
  ): Promise<string[]>;
}

/** Read-only order aggregate boundary (VCS-ORDERCORE-001). */
export interface VoiceChangeOrderReader {
  getOrderForRead(orderId: string): Promise<OwnedOrderRecord>;
}

export interface CreateVoiceBookingChangeToolPortOptions {
  repository: Pick<
    VoiceBookingRepository,
    "createOrGetTaskIntent" | "createProposal"
  >;
  authorization: VoiceChangeAuthorizationReader;
  orders: VoiceChangeOrderReader;
  now?: () => number;
  proposalTtlMs?: number;
}

/**
 * Implements the frozen `VoiceBookingChangeToolPort` (VCS-CONTRACT-001) for
 * `prepare_booking_change` and `prepare_booking_cancellation`. Every
 * prepared proposal seals a typed diff (or fee/version snapshot for
 * cancellation) plus the order's current `aggregateVersion`, so the paired
 * effect handler below can detect drift between preview and confirmation
 * instead of trusting a reused description.
 */
export function createVoiceBookingChangeToolPort(
  options: CreateVoiceBookingChangeToolPortOptions,
): VoiceBookingChangeToolPort {
  const now = options.now ?? (() => Date.now());
  const proposalTtlMs = options.proposalTtlMs ?? 180_000;

  return {
    async prepareBookingChange(
      args: Extract<
        VoiceAgentToolCall,
        { name: "prepare_booking_change" }
      >["args"],
      ctx: VoiceVerifiedExecutionContext,
    ): Promise<VoiceToolExecutionResult> {
      const corr = ctx.trusted.executionRef;
      // Only the composed gateway owns the paired transaction and readbacks.
      if (isReplacementTask(args.task_ref)) {
        return rejected(
          "prepare_booking_change",
          "CAPABILITY_UNAVAILABLE",
          "Use the session's replacement workflow.",
          corr,
        );
      }
      const { voiceSessionId, resourceScopeId } = ctx.trusted;

      const authorizedOrderIds =
        await options.authorization.listAuthorizedOrderIds(
          voiceSessionId,
          resourceScopeId,
        );
      if (!authorizedOrderIds.includes(args.booking_ref)) {
        return rejected(
          "prepare_booking_change",
          "RESOURCE_NOT_ACCESSIBLE",
          "Order is not accessible in this session.",
          corr,
        );
      }

      const order = await options.orders
        .getOrderForRead(args.booking_ref)
        .catch(() => null);
      if (!order) {
        return rejected(
          "prepare_booking_change",
          "RESOURCE_NOT_ACCESSIBLE",
          "Order not found.",
          corr,
        );
      }
      if (order.status === "cancelled" || order.status === "completed") {
        return rejected(
          "prepare_booking_change",
          "ORDER_VERSION_CHANGED",
          `Order in '${order.status}' status cannot be changed.`,
          corr,
        );
      }
      if (
        !order.bookingRequirements &&
        hasUnsafeBookingRequirementChanges(args.changes)
      ) {
        return rejected(
          "prepare_booking_change",
          "CAPABILITY_UNAVAILABLE",
          "This order has no recorded passenger-count/luggage-size/accessibility requirements baseline; voice change cannot safely apply that field. Please use agent handoff.",
          corr,
        );
      }

      const diffDescriptions = describeBookingChange(args.changes);
      const taskRef =
        args.task_ref ??
        deterministicRef(
          "task_chg",
          voiceSessionId,
          "prepare_booking_change",
          corr,
        );
      const operationRef = deterministicRef(
        "op_chg",
        voiceSessionId,
        "prepare_booking_change",
        corr,
      );
      const proposalRef = deterministicRef(
        "prop_chg",
        voiceSessionId,
        "prepare_booking_change",
        corr,
      );
      const authoritativeReadback = `請確認修改訂單 ${args.booking_ref}：${diffDescriptions.join("、")}。確認後才會送出變更。`;
      const payload = {
        bookingRef: args.booking_ref,
        changes: args.changes,
        expectedAggregateVersion: order.aggregateVersion ?? 1,
      };
      const expiresAt = new Date(now() + proposalTtlMs).toISOString();

      const intent = await options.repository.createOrGetTaskIntent({
        voiceSessionId,
        taskRef,
        operationRef,
        action: "change_booking",
        effect: "change_booking",
        targetResourceType: "order",
        targetResourceRef: args.booking_ref,
      });
      const proposal = await options.repository.createProposal({
        proposalRef,
        voiceSessionId,
        intentId: intent.intentId,
        taskRef,
        operationRef,
        proposalVersion: 1,
        effect: "change_booking",
        resourceRefs: [args.booking_ref],
        payload,
        payloadHash: computePayloadHash(payload),
        resourceVersions: {
          [args.booking_ref]: String(order.aggregateVersion ?? 1),
        },
        policyVersion: `order-v${order.aggregateVersion ?? 1}`,
        locationEvidenceRefs: [
          ...(args.changes.pickup_location_ref
            ? [args.changes.pickup_location_ref]
            : []),
          ...(args.changes.dropoff_location_ref
            ? [args.changes.dropoff_location_ref]
            : []),
        ],
        authoritativeReadback,
        readbackVersion: "v1",
        confirmationPurpose: "change_booking",
        expiresAt,
      });

      return ok(
        "prepare_booking_change",
        {
          task_ref: taskRef,
          operation_ref: operationRef,
          proposal_ref: proposal.proposalRef,
          effect: "change_booking",
          booking_ref: args.booking_ref,
          diff_summary: diffDescriptions.join("、"),
          authoritative_readback: authoritativeReadback,
          expires_at: expiresAt,
        },
        corr,
        ["present_confirmation"],
      );
    },

    async prepareBookingCancellation(
      args: Extract<
        VoiceAgentToolCall,
        { name: "prepare_booking_cancellation" }
      >["args"],
      ctx: VoiceVerifiedExecutionContext,
    ): Promise<VoiceToolExecutionResult> {
      const corr = ctx.trusted.executionRef;
      // Only the composed gateway owns the paired transaction and readbacks.
      if (isReplacementTask(args.task_ref)) {
        return rejected(
          "prepare_booking_cancellation",
          "CAPABILITY_UNAVAILABLE",
          "Use the session's replacement workflow.",
          corr,
        );
      }
      const { voiceSessionId, resourceScopeId } = ctx.trusted;

      const authorizedOrderIds =
        await options.authorization.listAuthorizedOrderIds(
          voiceSessionId,
          resourceScopeId,
        );
      if (!authorizedOrderIds.includes(args.booking_ref)) {
        return rejected(
          "prepare_booking_cancellation",
          "RESOURCE_NOT_ACCESSIBLE",
          "Order is not accessible in this session.",
          corr,
        );
      }

      const order = await options.orders
        .getOrderForRead(args.booking_ref)
        .catch(() => null);
      if (!order) {
        return rejected(
          "prepare_booking_cancellation",
          "RESOURCE_NOT_ACCESSIBLE",
          "Order not found.",
          corr,
        );
      }

      // Merely previewing the cancellation fee/policy never mutates the
      // order -- only a later `respond_to_confirmation` confirm can trigger
      // the paired effect handler's `cancelOwnedOrder` call below.
      const evaluation = isOrderCancelableWindow(order);
      if (!evaluation.cancelable) {
        return rejected(
          "prepare_booking_cancellation",
          "ORDER_VERSION_CHANGED",
          evaluation.policyNote,
          corr,
        );
      }

      const taskRef =
        args.task_ref ??
        deterministicRef(
          "task_cancel",
          voiceSessionId,
          "prepare_booking_cancellation",
          corr,
        );
      const operationRef = deterministicRef(
        "op_cancel",
        voiceSessionId,
        "prepare_booking_cancellation",
        corr,
      );
      const proposalRef = deterministicRef(
        "prop_cancel",
        voiceSessionId,
        "prepare_booking_cancellation",
        corr,
      );
      const authoritativeReadback = `請確認是否取消訂單 ${args.booking_ref}：${evaluation.policyNote}`;
      const payload = {
        bookingRef: args.booking_ref,
        reason: args.reason ?? "passenger_requested",
        feeMinor: evaluation.feeMinor,
        feeKnown: evaluation.feeKnown,
        expectedAggregateVersion: order.aggregateVersion ?? 1,
      };
      const expiresAt = new Date(now() + proposalTtlMs).toISOString();

      const intent = await options.repository.createOrGetTaskIntent({
        voiceSessionId,
        taskRef,
        operationRef,
        action: "cancel_booking",
        effect: "cancel_booking",
        targetResourceType: "order",
        targetResourceRef: args.booking_ref,
      });
      const proposal = await options.repository.createProposal({
        proposalRef,
        voiceSessionId,
        intentId: intent.intentId,
        taskRef,
        operationRef,
        proposalVersion: 1,
        effect: "cancel_booking",
        resourceRefs: [args.booking_ref],
        payload,
        payloadHash: computePayloadHash(payload),
        resourceVersions: {
          [args.booking_ref]: String(order.aggregateVersion ?? 1),
        },
        policyVersion: `cancel-policy-v1:${order.runtimeProfileCode}`,
        locationEvidenceRefs: [],
        amountMinor: evaluation.feeMinor,
        currency: "TWD",
        amountBasis: evaluation.feeKnown ? "fixed" : "estimate",
        authoritativeReadback,
        readbackVersion: "v1",
        confirmationPurpose: "cancel_booking",
        expiresAt,
      });

      return ok(
        "prepare_booking_cancellation",
        {
          task_ref: taskRef,
          operation_ref: operationRef,
          proposal_ref: proposal.proposalRef,
          effect: "cancel_booking",
          booking_ref: args.booking_ref,
          fee_minor: evaluation.feeMinor,
          fee_known: evaluation.feeKnown,
          currency: "TWD",
          policy_note: evaluation.policyNote,
          authoritative_readback: authoritativeReadback,
          expires_at: expiresAt,
        },
        corr,
        ["present_confirmation"],
      );
    },
  };
}

/** Read-only location resolution boundary (VCS-GEO-001). */
export interface VoiceChangeLocationReader {
  findResolvedLocationByRef(
    voiceSessionId: string,
    locationRef: string,
  ): Promise<Record<string, unknown> | null>;
}

/**
 * ORDERCORE's real transaction primitives this module commits through --
 * never a bespoke mutation path, never a system/tenant bypass.
 */
export interface VoiceOrderTransactionWriter {
  commitVoiceOrderMutation<TResult>(
    orderId: string,
    context: string,
    prepare: (
      current: OwnedOrderRecord,
      currentVersion: number,
    ) => { order: OwnedOrderRecord; result: TResult },
  ): Promise<TResult>;

  cancelOwnedOrder(
    orderId: string,
    command: { reason: string },
  ): Promise<OwnedOrderRecord>;
}

function actionKeyFor(
  voiceSessionId: string,
  effect: "change_booking" | "cancel_booking",
  operationRef: string,
): string {
  return `${voiceSessionId}:${effect}:${operationRef}`;
}

export interface CreateVoiceBookingChangeEffectHandlerOptions {
  repository: Pick<VoiceBookingRepository, "findProposalByRef">;
  orders: VoiceOrderTransactionWriter;
  locations?: VoiceChangeLocationReader;
}

/**
 * Implements the `change_booking` `VoiceConfirmationEffectHandler`.
 *
 * `input.proposal` is the frozen `PreparedProposal` contract, which carries
 * only `payloadHash` across the tool-execution gateway boundary -- the typed
 * diff `prepareBookingChange` sealed is this domain's own stored proposal
 * record, re-read here by `proposalRef` and verified against the same hash
 * before any field is written, so a tampered or stale proposal cannot drive
 * a mutation the caller never actually confirmed.
 */
export function createVoiceBookingChangeEffectHandler(
  options: CreateVoiceBookingChangeEffectHandlerOptions,
): VoiceConfirmationEffectHandler {
  return {
    effect: "change_booking",

    async executeConfirmedEffect(input): Promise<VoiceOperationReceiptView> {
      const stored = await options.repository.findProposalByRef(
        input.proposal.proposalRef,
      );
      if (
        !stored ||
        isRebook(stored) ||
        stored.payloadHash !== input.proposal.payloadHash
      ) {
        throw new ApiRequestError(
          409,
          "VOICE_ACTION_PAYLOAD_CONFLICT",
          "Change proposal payload could not be re-verified at confirmation time.",
        );
      }
      const payload = stored.payload as {
        bookingRef?: unknown;
        changes?: unknown;
        expectedAggregateVersion?: unknown;
      };
      const bookingRef =
        typeof payload.bookingRef === "string" ? payload.bookingRef : null;
      if (!bookingRef) {
        throw new ApiRequestError(
          409,
          "VOICE_ACTION_PAYLOAD_CONFLICT",
          "Change proposal is missing its booking reference.",
        );
      }
      const expectedVersion =
        typeof payload.expectedAggregateVersion === "number"
          ? payload.expectedAggregateVersion
          : 1;
      const changes = (payload.changes ?? {}) as Record<string, unknown>;

      const updatedPickup =
        typeof changes.pickup_location_ref === "string" && options.locations
          ? await options.locations.findResolvedLocationByRef(
              input.voiceSessionId,
              changes.pickup_location_ref,
            )
          : null;
      const updatedDropoff =
        typeof changes.dropoff_location_ref === "string" && options.locations
          ? await options.locations.findResolvedLocationByRef(
              input.voiceSessionId,
              changes.dropoff_location_ref,
            )
          : null;

      const updated = await options.orders.commitVoiceOrderMutation(
        bookingRef,
        "voice-booking-change-tools:change_booking",
        (current, currentVersion) => {
          if (currentVersion !== expectedVersion) {
            throw new ApiRequestError(
              409,
              "ORDER_VERSION_CHANGED",
              "Order changed concurrently before confirmation commit.",
            );
          }
          if (
            !current.bookingRequirements &&
            hasUnsafeBookingRequirementChanges(changes)
          ) {
            // Safety net mirroring the `prepareBookingChange` check above
            // against a fresh read: `bookingRequirements` could not have
            // been removed between preview and commit (it is only ever
            // merged forward, never cleared), but never silently drop the
            // field here either if that invariant is ever wrong.
            throw new ApiRequestError(
              409,
              "CAPABILITY_UNAVAILABLE",
              "This order has no recorded passenger-count/luggage-size/accessibility requirements baseline; voice change cannot safely apply that field.",
            );
          }
          const hasRequirementChanges =
            typeof changes.passenger_count === "number" ||
            typeof changes.luggage_count === "number" ||
            changes.luggage_size === "standard" ||
            changes.luggage_size === "oversized" ||
            Array.isArray(changes.required_capabilities);
          const nextLuggageSize: "standard" | "oversized" | undefined =
            changes.luggage_size === "standard" ||
            changes.luggage_size === "oversized"
              ? changes.luggage_size
              : undefined;
          const nextRequirements: BookingRequirements | undefined =
            hasRequirementChanges && current.bookingRequirements
              ? {
                  ...current.bookingRequirements,
                  ...(typeof changes.passenger_count === "number"
                    ? { passengerCount: changes.passenger_count }
                    : {}),
                  ...(typeof changes.luggage_count === "number"
                    ? { luggageCount: changes.luggage_count }
                    : {}),
                  ...(nextLuggageSize !== undefined
                    ? { luggageSize: nextLuggageSize }
                    : {}),
                  ...(Array.isArray(changes.required_capabilities)
                    ? {
                        requiredCapabilities:
                          changes.required_capabilities as BookingRequirements["requiredCapabilities"],
                      }
                    : {}),
                }
              : current.bookingRequirements;
          const resolvedPickupAddress = updatedPickup
            ? ((updatedPickup.address as
                | OwnedOrderRecord["pickup"]
                | undefined) ??
              (updatedPickup as unknown as OwnedOrderRecord["pickup"]))
            : current.pickup;
          const nextPickup =
            typeof changes.pickup_point_ref === "string"
              ? {
                  ...resolvedPickupAddress,
                  addressId: changes.pickup_point_ref,
                }
              : updatedPickup
                ? resolvedPickupAddress
                : undefined;
          const resolvedDropoffAddress = updatedDropoff
            ? ((updatedDropoff.address as
                | OwnedOrderRecord["dropoff"]
                | undefined) ??
              (updatedDropoff as unknown as OwnedOrderRecord["dropoff"]))
            : undefined;
          const changedTiming =
            changes.timing && typeof changes.timing === "object"
              ? (changes.timing as { mode?: string; pickup_at?: string })
              : null;
          const nextOrder: OwnedOrderRecord = {
            ...current,
            ...(nextRequirements
              ? { bookingRequirements: nextRequirements }
              : {}),
            ...(typeof changes.luggage_count === "number"
              ? { luggageCount: changes.luggage_count }
              : {}),
            ...(nextPickup ? { pickup: nextPickup } : {}),
            ...(resolvedDropoffAddress
              ? { dropoff: resolvedDropoffAddress }
              : {}),
            ...(changedTiming?.mode === "scheduled" ||
            changedTiming?.mode === "on_demand"
              ? {
                  timingMode: changedTiming.mode,
                  dispatchSemantics:
                    changedTiming.mode === "scheduled"
                      ? "reservation"
                      : "realtime",
                  serviceProductCode:
                    changedTiming.mode === "scheduled"
                      ? "taxi_reservation"
                      : "taxi_realtime",
                }
              : {}),
            ...(changedTiming?.pickup_at
              ? {
                  requestedAt: new Date(
                    String(changedTiming.pickup_at),
                  ).toISOString(),
                }
              : {}),
            ...(typeof changes.passenger_instructions === "string"
              ? { notes: changes.passenger_instructions }
              : {}),
          };
          return { order: nextOrder, result: nextOrder };
        },
      );

      return {
        operationRef: input.proposal.operationRef,
        taskRef: input.proposal.taskRef,
        actionKey: actionKeyFor(
          input.voiceSessionId,
          "change_booking",
          input.proposal.operationRef,
        ),
        effect: "change_booking",
        state: "succeeded",
        receiptVersion: 1,
        resourceType: "order",
        resourceRef: updated.orderId ?? bookingRef,
        pendingReason: null,
        rejectionCode: null,
        updatedAt: new Date().toISOString(),
      };
    },
  };
}

export interface CreateVoiceBookingCancellationEffectHandlerOptions {
  repository: Pick<VoiceBookingRepository, "findProposalByRef">;
  orders: VoiceChangeOrderReader & VoiceOrderTransactionWriter;
}

/**
 * Implements the `cancel_booking` `VoiceConfirmationEffectHandler`.
 *
 * Re-reads the order immediately before committing and rejects with
 * `ORDER_VERSION_CHANGED` if the aggregate version, cancelability window, or
 * fee/policy snapshot drifted from what `prepareBookingCancellation` showed
 * the caller -- the caller must re-confirm against the new facts rather than
 * have a stale confirmation silently applied. Only after that re-validation
 * passes does it call `OwnedMobilityService.cancelOwnedOrder`, ORDERCORE's
 * existing tenant/passenger-scoped cancellation path; this handler never
 * assumes a tenant identity or bypasses that check itself.
 */
export function createVoiceBookingCancellationEffectHandler(
  options: CreateVoiceBookingCancellationEffectHandlerOptions,
): VoiceConfirmationEffectHandler {
  return {
    effect: "cancel_booking",

    async executeConfirmedEffect(input): Promise<VoiceOperationReceiptView> {
      const stored = await options.repository.findProposalByRef(
        input.proposal.proposalRef,
      );
      if (
        !stored ||
        isRebook(stored) ||
        stored.payloadHash !== input.proposal.payloadHash
      ) {
        throw new ApiRequestError(
          409,
          "VOICE_ACTION_PAYLOAD_CONFLICT",
          "Cancellation proposal payload could not be re-verified at confirmation time.",
        );
      }
      const payload = stored.payload as {
        bookingRef?: unknown;
        reason?: unknown;
        feeMinor?: unknown;
        feeKnown?: unknown;
        expectedAggregateVersion?: unknown;
      };
      const bookingRef =
        typeof payload.bookingRef === "string" ? payload.bookingRef : null;
      if (!bookingRef) {
        throw new ApiRequestError(
          409,
          "VOICE_ACTION_PAYLOAD_CONFLICT",
          "Cancellation proposal is missing its booking reference.",
        );
      }
      const reason =
        typeof payload.reason === "string"
          ? payload.reason
          : "passenger_requested";
      const expectedVersion =
        typeof payload.expectedAggregateVersion === "number"
          ? payload.expectedAggregateVersion
          : null;
      const expectedFeeKnown = Boolean(payload.feeKnown);
      const expectedFeeMinor =
        payload.feeMinor === undefined
          ? null
          : (payload.feeMinor as number | null);

      const currentOrder = await options.orders
        .getOrderForRead(bookingRef)
        .catch(() => null);
      if (!currentOrder) {
        throw new ApiRequestError(
          409,
          "ORDER_VERSION_CHANGED",
          "Order could not be re-read at confirmation time.",
        );
      }
      if (
        expectedVersion !== null &&
        (currentOrder.aggregateVersion ?? 1) !== expectedVersion
      ) {
        throw new ApiRequestError(
          409,
          "ORDER_VERSION_CHANGED",
          "Order version changed after cancellation preview; please re-confirm.",
        );
      }
      const reEvaluated = isOrderCancelableWindow(currentOrder);
      if (!reEvaluated.cancelable) {
        throw new ApiRequestError(
          409,
          "ORDER_VERSION_CHANGED",
          reEvaluated.policyNote,
        );
      }
      if (
        reEvaluated.feeKnown !== expectedFeeKnown ||
        reEvaluated.feeMinor !== expectedFeeMinor
      ) {
        throw new ApiRequestError(
          409,
          "ORDER_VERSION_CHANGED",
          "Cancellation fee or policy changed after preview; please re-confirm.",
        );
      }

      // Only now -- after every snapshot re-validated -- release the order
      // through ORDERCORE's own cancellation transaction.
      const cancelled = await options.orders.cancelOwnedOrder(bookingRef, {
        reason,
      });

      return {
        operationRef: input.proposal.operationRef,
        taskRef: input.proposal.taskRef,
        actionKey: actionKeyFor(
          input.voiceSessionId,
          "cancel_booking",
          input.proposal.operationRef,
        ),
        effect: "cancel_booking",
        state: "succeeded",
        receiptVersion: 1,
        resourceType: "order",
        resourceRef: cancelled.orderId ?? bookingRef,
        pendingReason: null,
        rejectionCode: null,
        updatedAt: new Date().toISOString(),
      };
    },
  };
}
