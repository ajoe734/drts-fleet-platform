import { Injectable, Optional } from "@nestjs/common";
import type {
  OwnedOrderRecord,
  VoiceCapabilityTokenClaims,
  VoiceIdentityGrant,
} from "@drts/contracts";

import { assertVoiceCapabilityScope } from "../../common/auth";
import { ApiRequestError } from "../../common/api-envelope";
import {
  DEFAULT_HISTORICAL_ORDER_LIMIT,
  DEFAULT_HISTORICAL_ORDER_LOOKBACK_DAYS,
  MAX_HISTORICAL_ORDER_LIMIT,
  MAX_HISTORICAL_ORDER_LOOKBACK_DAYS,
  OwnedMobilityRepository,
  normalizePhoneForOwnershipMatch,
  type HistoricalOrderWithScopeMeta,
} from "../owned-mobility/owned-mobility.repository";
import {
  VoiceBookingRepository,
  type VoiceCallResourceLinkRecord,
  type VoiceQueryExecutor,
} from "./voice-booking.repository";

export const CALL_RESOURCE_LINK_OWNERSHIP_GRANT_BOUND_OPERATION =
  "grant_bound_operation";

/**
 * Distinguishes orders created/bound within this voice session from audit links
 * recorded when mutating a grant-authorized historical order. Only session-origin
 * links confer baseline call-level authorization; `grant_bound_operation` links
 * (and legacy `backfill_call_session`) remain strictly audit/receipt records so
 * revoking or expiring the underlying `identity_grant` revokes access.
 */
export function isSessionOriginOrderLink(
  link: Pick<Partial<VoiceCallResourceLinkRecord>, "ownershipSource">,
): boolean {
  return (
    link.ownershipSource !== CALL_RESOURCE_LINK_OWNERSHIP_GRANT_BOUND_OPERATION &&
    link.ownershipSource !== "backfill_call_session"
  );
}

/**
 * Resolves the authoritative conversation mode from `voice.session`, falling
 * back to `dialogState` when `conversationMode` is omitted in older rows/mocks.
 */
export function resolveSessionConversationMode(session: {
  conversationMode?: string | null;
  dialogState?: string | null;
}): string {
  return (
    session.conversationMode ??
    (session.dialogState === "handoff_wait"
      ? "handoff_wait"
      : session.dialogState === "human_controlled"
        ? "human"
        : session.dialogState === "connecting"
          ? "connecting"
          : "active")
  );
}

export interface VoiceHistoricalOrderScope {
  resourceScopeId: string;
  brandId: string;
  operatingUnitId?: string | null;
  tenantId?: string | null;
}

export interface AuthorizedHistoricalOrderEntry {
  orderId: string;
  actorRole: "passenger" | "booker";
}

export interface ResolvedHistoricalOrdersResult {
  orderIds: string[];
  entries: AuthorizedHistoricalOrderEntry[];
  orderIdsByRole: {
    passenger: string[];
    booker: string[];
  };
  actorRole: "passenger" | "booker" | null;
}

function nonEmptyString(value: unknown): string | null {
  if (typeof value !== "string") {
    return null;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

/**
 * Extracts the authoritative tenant identifier from a `voice.resource_scope`
 * runtime mapping when present (null for consumer brand scopes without tenant).
 */
export function extractTenantIdFromRuntimeMapping(
  runtimeMapping: Record<string, unknown> | null | undefined,
): string | null {
  return nonEmptyString(runtimeMapping?.tenantId);
}

/**
 * Resolves the caller's ownership role for an order against a verified phone
 * using the existing passenger/booker rules. Never trusts `onsiteContact`,
 * `bookedBy`, `callId`, or human-editable `linked_order_id`.
 */
export function resolveOrderOwnershipRoleForPhone(
  order: OwnedOrderRecord,
  verifiedPhone: string,
): "passenger" | "booker" | null {
  const normalizedVerified = normalizePhoneForOwnershipMatch(verifiedPhone);
  if (!normalizedVerified) {
    return null;
  }

  const passengerCandidates = [
    order.passenger?.phone,
    (order.passenger as { mobile?: string | null } | undefined)?.mobile,
    order.bookingRequirements?.passengerContact?.phone,
  ];
  for (const candidate of passengerCandidates) {
    if (
      typeof candidate === "string" &&
      normalizePhoneForOwnershipMatch(candidate) === normalizedVerified
    ) {
      return "passenger";
    }
  }

  const bookerPhone = order.bookingRequirements?.bookerContact?.phone;
  if (
    typeof bookerPhone === "string" &&
    normalizePhoneForOwnershipMatch(bookerPhone) === normalizedVerified
  ) {
    return "booker";
  }

  return null;
}

/**
 * Fails closed unless an order is strictly bound to the voice session's
 * brand, optional operating unit, resource scope, and tenant.
 */
export function isOrderWithinVoiceScope(
  order: OwnedOrderRecord,
  scope: VoiceHistoricalOrderScope,
  resolvedScopeMeta?: {
    scopeId?: string | null;
    brandId?: string | null;
    operatingUnitId?: string | null;
  } | null,
): boolean {
  const sessionBrandId = nonEmptyString(scope.brandId);
  const sessionScopeId = nonEmptyString(scope.resourceScopeId);
  if (!sessionBrandId || !sessionScopeId) {
    return false;
  }

  const sessionTenantId = nonEmptyString(scope.tenantId);
  const orderTenantId = nonEmptyString(order.tenantId);
  if (orderTenantId !== sessionTenantId) {
    return false;
  }

  const rawRecord = order as unknown as Record<string, unknown>;
  const explicitBrandId = nonEmptyString(rawRecord.brandId);
  const explicitOperatingUnitId = nonEmptyString(rawRecord.operatingUnitId);
  const orderScopeId =
    nonEmptyString(rawRecord.resourceScopeId) ??
    nonEmptyString(order.bookingQualification?.resourceScopeId);
  const resolvedScopeId = nonEmptyString(resolvedScopeMeta?.scopeId);
  const resolvedBrandId = nonEmptyString(resolvedScopeMeta?.brandId);
  const resolvedOperatingUnitId = nonEmptyString(
    resolvedScopeMeta?.operatingUnitId,
  );
  const hasResolvedScopeMeta = Boolean(
    resolvedScopeId || resolvedBrandId || resolvedOperatingUnitId,
  );
  const sessionOperatingUnitId = nonEmptyString(scope.operatingUnitId);

  if (explicitBrandId && explicitBrandId !== sessionBrandId) {
    return false;
  }
  if (resolvedBrandId && resolvedBrandId !== sessionBrandId) {
    return false;
  }
  if (resolvedScopeId && resolvedScopeId !== sessionScopeId) {
    return false;
  }
  if (
    explicitOperatingUnitId !== null &&
    explicitOperatingUnitId !== sessionOperatingUnitId
  ) {
    return false;
  }
  if (
    hasResolvedScopeMeta &&
    resolvedOperatingUnitId !== sessionOperatingUnitId
  ) {
    return false;
  }

  if (orderScopeId !== null) {
    return orderScopeId === sessionScopeId;
  }

  return (
    explicitBrandId === sessionBrandId &&
    explicitOperatingUnitId === sessionOperatingUnitId
  );
}

/**
 * SD §4.3 / §12.2: resolves "what order does this call own" and enforces
 * that a lookup only ever answers for the caller's own verified session and
 * resource scope. Deliberately never reads `crm.phase1_call_sessions
 * .linked_order_id` (SD §4.3: "不能只相信可由人工重新綁定的 call.linkedOrderId") --
 * that column is human-writable and is not evidence of an AI-originated
 * booking's ownership. Order attribution comes only from
 * `voice.intent.bound_order_id`, cross-checked against a matching
 * `succeeded` `voice.command_receipt` for the same intent/action.
 */
@Injectable()
export class VoiceBookingAuthorizationService {
  constructor(
    private readonly repository: VoiceBookingRepository,
    @Optional()
    private readonly ownedMobilityRepository?: OwnedMobilityRepository,
  ) {}

  /**
   * Returns the orderId this voice session legitimately owns, or `null` if
   * it has not created one (not-yet-bound is not an error). Throws on any
   * cross-scope access attempt or on an intent that claims a bound order
   * without a matching succeeded receipt (data-integrity fail-closed, never
   * exposes the mismatched state).
   */
  async resolveBoundOrderId(
    voiceSessionId: string,
    resourceScopeId: string,
  ): Promise<string | null> {
    const session = await this.repository.findSessionById(voiceSessionId);
    if (!session) {
      throw new ApiRequestError(
        403,
        "VOICE_SESSION_NOT_OWNER",
        "Voice session not found for this capability.",
      );
    }

    // Cross-brand/product fencing: a capability minted for one resource
    // scope must never resolve order data belonging to a session bound to a
    // different scope, even if the session id itself is otherwise valid.
    if (session.resourceScopeId !== resourceScopeId) {
      throw new ApiRequestError(
        403,
        "VOICE_SCOPE_DENIED",
        "Session does not belong to the authorized resource scope.",
      );
    }

    const resourceScope =
      await this.repository.findResourceScopeById(resourceScopeId);
    if (!resourceScope) {
      throw new ApiRequestError(
        403,
        "VOICE_SCOPE_DENIED",
        "Resource scope for this session could not be resolved.",
      );
    }

    const intents = await this.repository.listSessionIntents(voiceSessionId);
    const boundIntents = intents.filter((i) => Boolean(i.boundOrderId));
    if (boundIntents.length === 0) {
      return null;
    }

    const verifiedOrderIds: string[] = [];
    for (const intent of boundIntents) {
      const receipt = await this.repository.findReceiptByActionKey(
        resourceScope.brandId,
        session.callId,
        intent.intentId,
        intent.action,
      );
      if (
        !receipt ||
        receipt.status !== "succeeded" ||
        receipt.orderId !== intent.boundOrderId
      ) {
        throw new ApiRequestError(
          409,
          "VOICE_ACTION_PAYLOAD_CONFLICT",
          "Bound order is missing a matching succeeded command receipt.",
        );
      }
      if (receipt.orderId) {
        verifiedOrderIds.push(receipt.orderId);
      }
    }

    return verifiedOrderIds[0] ?? null;
  }

  /**
   * Lists order IDs directly bound to this voice session via succeeded same-call
   * order-creation receipts and session-origin `voice.call_resource_link` rows
   * (excluding `grant_bound_operation` historical mutation audit links). Never
   * reads `voice.identity_grant`, `crm.phase1_call_sessions.linked_order_id`,
   * or ANI alone.
   */
  async listSessionBoundOrderIds(
    voiceSessionId: string,
    resourceScopeId: string,
    executor?: VoiceQueryExecutor,
  ): Promise<string[]> {
    const session = executor
      ? await this.repository.findSessionById(voiceSessionId, executor)
      : await this.repository.findSessionById(voiceSessionId);
    if (!session) {
      throw new ApiRequestError(
        403,
        "VOICE_SESSION_NOT_OWNER",
        "Voice session not found for this capability.",
      );
    }
    if (session.resourceScopeId !== resourceScopeId) {
      throw new ApiRequestError(
        403,
        "VOICE_SCOPE_DENIED",
        "Session does not belong to the authorized resource scope.",
      );
    }
    const resourceScope = executor
      ? await this.repository.findResourceScopeById(resourceScopeId, executor)
      : await this.repository.findResourceScopeById(resourceScopeId);
    if (!resourceScope) {
      throw new ApiRequestError(
        403,
        "VOICE_SCOPE_DENIED",
        "Resource scope for this session could not be resolved.",
      );
    }
    if (resourceScope.status && resourceScope.status !== "active") {
      throw new ApiRequestError(
        403,
        "VOICE_SCOPE_DENIED",
        "Resource scope for this session is inactive.",
      );
    }

    const orderIds = new Set<string>();
    if (
      typeof this.repository.listSessionIntents === "function" &&
      typeof this.repository.findReceiptByActionKey === "function"
    ) {
      const intents = executor
        ? await this.repository.listSessionIntents(voiceSessionId, executor)
        : await this.repository.listSessionIntents(voiceSessionId);
      for (const intent of intents) {
        if (!intent.boundOrderId) continue;
        if (
          intent.action &&
          intent.action !== "create_owned_order" &&
          intent.action !== "create_booking"
        ) {
          continue;
        }
        const receipt = executor
          ? await this.repository.findReceiptByActionKey(
              resourceScope.brandId,
              session.callId,
              intent.intentId,
              intent.action,
              executor,
            )
          : await this.repository.findReceiptByActionKey(
              resourceScope.brandId,
              session.callId,
              intent.intentId,
              intent.action,
            );
        if (
          receipt &&
          receipt.status === "succeeded" &&
          receipt.orderId === intent.boundOrderId
        ) {
          orderIds.add(receipt.orderId);
        }
      }
    }

    if (typeof this.repository.listCallResourceLinks === "function") {
      const links = executor
        ? await this.repository.listCallResourceLinks(
            voiceSessionId,
            "order",
            executor,
          )
        : await this.repository.listCallResourceLinks(voiceSessionId, "order");
      for (const link of links) {
        if (!isSessionOriginOrderLink(link)) {
          continue;
        }
        orderIds.add(link.resourceRef);
      }
    }

    return [...orderIds];
  }

  /**
   * Lists all order IDs legitimately accessible in this voice session:
   * (1) orders bound via succeeded same-call receipts / session-origin links, plus
   * (2) order refs explicitly covered by an active `booking_access` identity grant.
   * Never trusts `crm.phase1_call_sessions.linked_order_id` or ANI alone.
   */
  async listAuthorizedOrderIds(
    voiceSessionId: string,
    resourceScopeId: string,
    executor?: VoiceQueryExecutor,
  ): Promise<string[]> {
    const orderIds = new Set<string>(
      await this.listSessionBoundOrderIds(
        voiceSessionId,
        resourceScopeId,
        executor,
      ),
    );

    if (typeof this.repository.listActiveIdentityGrants === "function") {
      const grants = executor
        ? await this.repository.listActiveIdentityGrants(
            voiceSessionId,
            "booking_access",
            executor,
          )
        : await this.repository.listActiveIdentityGrants(
            voiceSessionId,
            "booking_access",
          );
      const nowMs = Date.now();
      for (const grant of grants) {
        if (grant.purpose && grant.purpose !== "booking_access") {
          continue;
        }
        if (grant.revokedAt) {
          continue;
        }
        if (grant.expiresAt !== undefined) {
          const expiresMs = Date.parse(grant.expiresAt);
          if (!Number.isFinite(expiresMs) || expiresMs <= nowMs) {
            continue;
          }
        }
        // Never treat `accountVerified === true` as a wildcard; only grant
        // explicit resource refs authorized by ownership and scope checks.
        if (!Array.isArray(grant.allowedResourceRefs)) {
          continue;
        }
        for (const ref of grant.allowedResourceRefs) {
          if (typeof ref === "string" && ref.trim().length > 0) {
            orderIds.add(ref);
          }
        }
      }
    }

    return [...orderIds];
  }

  /**
   * Authorizes a booking mutation (`change_booking` / `cancel_booking`) at
   * prepare or inside the confirmation commit transaction. Same-call bound
   * orders stay authorized; historical orders require an active, unrevoked,
   * unexpired `booking_access` grant covering `orderId` (and matching
   * `expectedGrantRef` when bound on the proposal).
   */
  async resolveOrderMutationAuthorization(input: {
    voiceSessionId: string;
    resourceScopeId: string;
    orderId: string;
    expectedGrantRef?: string | null;
    executor?: VoiceQueryExecutor;
  }): Promise<
    | { authorized: true; source: "same_call_bound"; grantRef: null }
    | { authorized: true; source: "grant_bound"; grantRef: string }
    | { authorized: false; reason: string }
  > {
    let sessionBoundOrderIds: string[];
    try {
      sessionBoundOrderIds = await this.listSessionBoundOrderIds(
        input.voiceSessionId,
        input.resourceScopeId,
        input.executor,
      );
    } catch (err) {
      return {
        authorized: false,
        reason:
          err instanceof Error
            ? err.message
            : "Session scope authorization failed.",
      };
    }
    if (sessionBoundOrderIds.includes(input.orderId)) {
      return {
        authorized: true,
        source: "same_call_bound",
        grantRef: null,
      };
    }

    if (typeof this.repository.listActiveIdentityGrants === "function") {
      const grants = input.executor
        ? await this.repository.listActiveIdentityGrants(
            input.voiceSessionId,
            "booking_access",
            input.executor,
          )
        : await this.repository.listActiveIdentityGrants(
            input.voiceSessionId,
            "booking_access",
          );
      const nowMs = Date.now();
      for (const grant of grants) {
        if (grant.purpose && grant.purpose !== "booking_access") {
          continue;
        }
        if (grant.revokedAt) {
          continue;
        }
        if (grant.expiresAt !== undefined) {
          const expiresMs = Date.parse(grant.expiresAt);
          if (!Number.isFinite(expiresMs) || expiresMs <= nowMs) {
            continue;
          }
        }
        if (
          !Array.isArray(grant.allowedResourceRefs) ||
          !grant.allowedResourceRefs.includes(input.orderId)
        ) {
          continue;
        }
        if (
          input.expectedGrantRef &&
          grant.grantRef !== input.expectedGrantRef
        ) {
          continue;
        }
        return {
          authorized: true,
          source: "grant_bound",
          grantRef: grant.grantRef,
        };
      }
    }

    return {
      authorized: false,
      reason: "Order authorization is missing, revoked, or expired.",
    };
  }

  /**
   * Resolves historical order IDs owned by the freshly OTP-verified phone
   * within the session's brand, operating unit, resource scope, and tenant,
   * bounded by lookback window and row limit. Never grants on
   * `callback_contact` purpose.
   */
  async resolveAuthorizedHistoricalOrdersForVerifiedPhone(input: {
    voiceSessionId: string;
    resourceScopeId: string;
    verifiedPhone: string;
    purpose:
      | "booking_access"
      | "case_access"
      | "refund_access"
      | "callback_contact";
    verifiedScopeFallback?: {
      brandId: string;
      operatingUnitId?: string | null;
      runtimeMapping?: Record<string, unknown>;
    } | null;
    ownedMobilityRepository?: OwnedMobilityRepository;
    fallbackOrders?: readonly OwnedOrderRecord[];
    nowMs?: number;
    lookbackDays?: number;
    limit?: number;
  }): Promise<ResolvedHistoricalOrdersResult> {
    const emptyResult = (): ResolvedHistoricalOrdersResult => ({
      orderIds: [],
      entries: [],
      orderIdsByRole: { passenger: [], booker: [] },
      actorRole: "passenger",
    });
    if (input.purpose === "callback_contact") {
      return emptyResult();
    }
    if (!normalizePhoneForOwnershipMatch(input.verifiedPhone)) {
      return emptyResult();
    }

    if (typeof this.repository.findSessionById === "function") {
      const session = await this.repository.findSessionById(
        input.voiceSessionId,
      );
      if (session) {
        if (
          session.resourceScopeId &&
          session.resourceScopeId !== input.resourceScopeId
        ) {
          return emptyResult();
        }
        if (
          session.dialogState === "closed" ||
          (session.controlOwner && session.controlOwner !== "ai")
        ) {
          return emptyResult();
        }
        const mode = resolveSessionConversationMode(session);
        if (
          mode === "handoff_wait" ||
          mode === "connecting" ||
          mode === "human"
        ) {
          return emptyResult();
        }
      }
    }

    const resourceScope =
      typeof this.repository.findResourceScopeById === "function"
        ? await this.repository.findResourceScopeById(input.resourceScopeId)
        : null;
    if (resourceScope && resourceScope.status && resourceScope.status !== "active") {
      return emptyResult();
    }

    const brandId =
      nonEmptyString(resourceScope?.brandId) ??
      nonEmptyString(input.verifiedScopeFallback?.brandId) ??
      "";
    if (!brandId) {
      return emptyResult();
    }
    const operatingUnitId = resourceScope
      ? nonEmptyString(resourceScope.operatingUnitId)
      : nonEmptyString(input.verifiedScopeFallback?.operatingUnitId);
    const tenantId = extractTenantIdFromRuntimeMapping(
      resourceScope
        ? resourceScope.runtimeMapping
        : input.verifiedScopeFallback?.runtimeMapping,
    );

    const nowMs = input.nowMs ?? Date.now();
    const lookbackDays = Math.max(
      1,
      Math.min(
        MAX_HISTORICAL_ORDER_LOOKBACK_DAYS,
        Math.trunc(input.lookbackDays ?? DEFAULT_HISTORICAL_ORDER_LOOKBACK_DAYS),
      ),
    );
    const createdSince = new Date(nowMs - lookbackDays * 86_400_000);
    const limit = Math.max(
      1,
      Math.min(
        MAX_HISTORICAL_ORDER_LIMIT,
        Math.trunc(input.limit ?? DEFAULT_HISTORICAL_ORDER_LIMIT),
      ),
    );

    let candidates: HistoricalOrderWithScopeMeta[] = [];
    const ownedRepo =
      input.ownedMobilityRepository ?? this.ownedMobilityRepository;
    if (ownedRepo && typeof ownedRepo.isEnabled === "function" && ownedRepo.isEnabled()) {
      candidates = await ownedRepo.listHistoricalOrdersWithScopeByContactPhone({
        phone: input.verifiedPhone,
        brandId,
        resourceScopeId: input.resourceScopeId,
        operatingUnitId,
        tenantId,
        createdSince,
        limit,
      });
    } else if (
      typeof this.repository.isEnabled === "function" &&
      this.repository.isEnabled() &&
      typeof this.repository.withTransaction === "function"
    ) {
      candidates = await this.repository.withTransaction((tx) =>
        new OwnedMobilityRepository().listHistoricalOrdersWithScopeByContactPhone(
          {
            phone: input.verifiedPhone,
            brandId,
            resourceScopeId: input.resourceScopeId,
            operatingUnitId,
            tenantId,
            createdSince,
            limit,
          },
          tx,
        ),
      );
    } else if (input.fallbackOrders) {
      const createdSinceMs = createdSince.getTime();
      candidates = [...input.fallbackOrders]
        .filter((order) => {
          const createdMs = Date.parse(order.createdAt);
          return Number.isFinite(createdMs) && createdMs >= createdSinceMs;
        })
        .sort((a, b) => {
          const updatedDiff =
            (Date.parse(b.updatedAt) || 0) - (Date.parse(a.updatedAt) || 0);
          if (updatedDiff !== 0) return updatedDiff;
          const createdDiff =
            (Date.parse(b.createdAt) || 0) - (Date.parse(a.createdAt) || 0);
          if (createdDiff !== 0) return createdDiff;
          return b.orderId.localeCompare(a.orderId);
        })
        .map((order) => ({
          order,
          resolvedScopeId: null,
          resolvedScopeBrandId: null,
          resolvedScopeOperatingUnitId: null,
        }));
    }

    const scope: VoiceHistoricalOrderScope = {
      resourceScopeId: input.resourceScopeId,
      brandId,
      operatingUnitId,
      tenantId,
    };
    const createdSinceMs = createdSince.getTime();
    const orderIds: string[] = [];
    const entries: AuthorizedHistoricalOrderEntry[] = [];
    const orderIdsByRole: { passenger: string[]; booker: string[] } = {
      passenger: [],
      booker: [],
    };
    const seen = new Set<string>();

    for (const candidate of candidates) {
      const { order } = candidate;
      const createdMs = Date.parse(order.createdAt);
      if (!Number.isFinite(createdMs) || createdMs < createdSinceMs) {
        continue;
      }
      if (
        !isOrderWithinVoiceScope(order, scope, {
          scopeId: candidate.resolvedScopeId ?? null,
          brandId: candidate.resolvedScopeBrandId,
          operatingUnitId: candidate.resolvedScopeOperatingUnitId,
        })
      ) {
        continue;
      }
      const role = resolveOrderOwnershipRoleForPhone(order, input.verifiedPhone);
      if (!role) {
        continue;
      }
      if (!seen.has(order.orderId)) {
        seen.add(order.orderId);
        orderIds.push(order.orderId);
        entries.push({ orderId: order.orderId, actorRole: role });
        orderIdsByRole[role].push(order.orderId);
        if (orderIds.length >= limit) {
          break;
        }
      }
    }

    const actorRole: "passenger" | "booker" | null =
      orderIdsByRole.passenger.length > 0 && orderIdsByRole.booker.length > 0
        ? null
        : orderIdsByRole.booker.length > 0
          ? "booker"
          : "passenger";

    return { orderIds, entries, orderIdsByRole, actorRole };
  }

  /**
   * `get_bound_booking_status` (SD §6.3): "本通新單或有效 passenger proof；最少資訊".
   * The only input is the verified capability itself -- there is no
   * orderId/callId parameter a caller could substitute to reach another
   * passenger's booking, and a session with no bound order returns `null`
   * rather than any other passenger's data.
   */
  async getBoundBookingStatus(
    claims: VoiceCapabilityTokenClaims,
  ): Promise<{ orderId: string } | null> {
    assertVoiceCapabilityScope(claims, "order_read_bound");

    const orderId = await this.resolveBoundOrderId(
      claims.voiceSessionId,
      claims.resourceScopeId,
    );
    return orderId ? { orderId } : null;
  }

  /**
   * Fails closed unless `orderId` is either:
   * (1) legitimately owned by this voice session via succeeded receipt / link, OR
   * (2) covered by an active, unexpired, unrevoked `VoiceIdentityGrant` with
   *     `"booking_access"` scope (never `callback_contact` alone, never ANI alone,
   *     never trusting model `verified: true` or `linked_order_id`).
   */
  async assertAuthorizedOrderAccess(
    voiceSessionId: string,
    resourceScopeId: string,
    orderId: string,
    grant?: VoiceIdentityGrant | null,
    nowMs = Date.now(),
  ): Promise<{ orderId: string; grantedBy: "session" | "identity_grant" }> {
    const ownedOrderIds = await this.listAuthorizedOrderIds(
      voiceSessionId,
      resourceScopeId,
    );
    if (ownedOrderIds.includes(orderId)) {
      return { orderId, grantedBy: "session" };
    }
    if (grant && grant.voiceSessionId === voiceSessionId) {
      if (grant.revokedAt !== null) {
        throw new ApiRequestError(
          403,
          "VOICE_GRANT_REVOKED",
          "Identity grant has been revoked.",
        );
      }
      if (
        !Number.isFinite(Date.parse(grant.expiresAt)) ||
        Date.parse(grant.expiresAt) <= nowMs
      ) {
        throw new ApiRequestError(
          403,
          "VOICE_GRANT_EXPIRED",
          "Identity grant has expired.",
        );
      }
      if (!grant.allowedScopes.includes("booking_access")) {
        throw new ApiRequestError(
          403,
          "VOICE_SCOPE_DENIED",
          "Identity grant does not authorize booking access.",
        );
      }
      if (!grant.boundBookingRefs.includes(orderId)) {
        throw new ApiRequestError(
          403,
          "VOICE_RESOURCE_NOT_ACCESSIBLE",
          "Requested order is outside the authorized booking grant.",
        );
      }
      return { orderId, grantedBy: "identity_grant" };
    }
    throw new ApiRequestError(
      403,
      "VOICE_RESOURCE_NOT_ACCESSIBLE",
      "Caller is not authorized to access this order.",
    );
  }
}
