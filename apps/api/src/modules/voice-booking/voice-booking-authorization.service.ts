import { Injectable } from "@nestjs/common";
import type {
  VoiceCapabilityTokenClaims,
  VoiceIdentityGrant,
} from "@drts/contracts";

import { assertVoiceCapabilityScope } from "../../common/auth";
import { ApiRequestError } from "../../common/api-envelope";
import { VoiceBookingRepository } from "./voice-booking.repository";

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
  constructor(private readonly repository: VoiceBookingRepository) {}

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
   * Lists all order IDs legitimately accessible in this voice session:
   * (1) orders bound via succeeded call receipts, plus
   * (2) order refs explicitly covered by an active `booking_access` identity grant.
   * Never trusts `crm.phase1_call_sessions.linked_order_id` or ANI alone.
   */
  async listAuthorizedOrderIds(
    voiceSessionId: string,
    resourceScopeId: string,
  ): Promise<string[]> {
    const session = await this.repository.findSessionById(voiceSessionId);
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
    const resourceScope =
      await this.repository.findResourceScopeById(resourceScopeId);
    if (!resourceScope) {
      throw new ApiRequestError(
        403,
        "VOICE_SCOPE_DENIED",
        "Resource scope for this session could not be resolved.",
      );
    }

    const orderIds = new Set<string>();
    const intents = await this.repository.listSessionIntents(voiceSessionId);
    for (const intent of intents) {
      if (!intent.boundOrderId) continue;
      const receipt = await this.repository.findReceiptByActionKey(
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

    if (typeof this.repository.listCallResourceLinks === "function") {
      const links = await this.repository.listCallResourceLinks(
        voiceSessionId,
        "order",
      );
      for (const link of links) {
        orderIds.add(link.resourceRef);
      }
    }

    if (typeof this.repository.listActiveIdentityGrants === "function") {
      const grants = await this.repository.listActiveIdentityGrants(
        voiceSessionId,
        "booking_access",
      );
      for (const grant of grants) {
        for (const ref of grant.allowedResourceRefs) {
          orderIds.add(ref);
        }
      }
    }

    return [...orderIds];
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
      if (
        grant.boundBookingRefs.length > 0 &&
        !grant.boundBookingRefs.includes(orderId)
      ) {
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
