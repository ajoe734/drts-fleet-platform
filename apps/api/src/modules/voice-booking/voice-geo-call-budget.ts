import type { GoogleDestinationsBudget } from "../geo/geo.provider";
import type { VoiceSessionRepository } from "./voice-session.repository";
import type { VoiceToolDomainPorts } from "./voice-tool-gateway.service";

type GatewayContext = Pick<
  Parameters<VoiceToolDomainPorts["executeToolCall"]>[1],
  "claims" | "verifiedCallScope"
>;

/**
 * Bind only after VoiceToolGatewayService.assertCurrent. Pass this budget to
 * GeoCallScope even when the repository is unavailable: an unbound scope
 * would silently start a new local allowance on every tool execution.
 */
export class VoiceGeoCallBudget implements GoogleDestinationsBudget {
  private readonly binding;

  constructor(
    private readonly sessions: VoiceSessionRepository | undefined,
    { claims, verifiedCallScope }: GatewayContext,
  ) {
    // Snapshot the verified identity, never a tool argument or a caller-supplied call ID.
    this.binding =
      verifiedCallScope && claims.scopes.includes("address_resolve")
        ? {
            sessionId: claims.voiceSessionId,
            scopeId: claims.resourceScopeId,
            leaseEpoch: claims.leaseEpoch,
            routeVersion: claims.routeProfileVersion,
            expiresAt: claims.exp * 1000,
            lineId: verifiedCallScope.lineBindingId,
            brandId: verifiedCallScope.resourceScope.brandId,
          }
        : null;
  }

  async reserveGoogleDestinations(
    requested: number,
    callLimit: number,
  ): Promise<number> {
    const binding = this.binding;
    if (
      !binding ||
      !this.sessions ||
      !(binding.expiresAt > Date.now()) ||
      !Number.isSafeInteger(requested) ||
      requested <= 0 ||
      !Number.isSafeInteger(callLimit) ||
      callLimit <= 0
    )
      return 0;

    try {
      return await this.sessions.withTransaction(async (tx) => {
        // Keep lock waits within the provider's 1500 ms enrichment deadline.
        await tx.query("SET LOCAL lock_timeout = '1s'");
        // Revalidate gateway ownership at spend time. The V0086 forward FK
        // identifies the call. V0088's optional reverse link can identify a
        // different session on that same call. Lock the parent before reading
        // usage, and hold session/scope against close or revocation until commit.
        const { rows } = await tx.query<{
          call_id: string;
          voice_destinations_used: number;
          voice_destinations_limit: number;
        }>(
          `SELECT c.call_id, c.voice_destinations_used, c.voice_destinations_limit
           FROM voice.session s
           JOIN voice.resource_scope r ON r.scope_id = s.resource_scope_id
           JOIN crm.phase1_call_sessions c ON c.call_id = s.call_id
           WHERE s.voice_session_id = $1 AND s.resource_scope_id = $2
             AND s.lease_epoch = $3 AND s.route_profile_version = $4
             AND s.line_binding_id = $5 AND r.brand_id = $6 AND r.status = 'active'
             AND s.control_owner = 'ai' AND s.dialog_state <> 'closed'
             AND s.media_state <> 'ended' AND s.conversation_mode IN ('active', 'handoff_wait')
             AND c.status = 'active' AND c.record->>'endedAt' IS NULL
             AND COALESCE(c.record->>'status', 'active') = 'active'
             AND COALESCE(c.record->>'callId', c.call_id) = c.call_id
             AND (c.voice_session_id IS NULL OR EXISTS (
               SELECT 1 FROM voice.session linked
               WHERE linked.voice_session_id = c.voice_session_id AND linked.call_id = c.call_id
                 AND linked.resource_scope_id = s.resource_scope_id
             ))
             -- Also cover terminal sessions that predate V0148.
             AND NOT EXISTS (
               SELECT 1 FROM voice.session ended WHERE ended.call_id = c.call_id
                 AND (ended.dialog_state = 'closed' OR ended.media_state = 'ended'
                      OR ended.conversation_mode IN ('closing', 'closed'))
             )
           FOR SHARE OF s, r FOR NO KEY UPDATE OF c`,
          [
            binding.sessionId,
            binding.scopeId,
            binding.leaseEpoch,
            binding.routeVersion,
            binding.lineId,
            binding.brandId,
          ],
        );
        const call = rows[0];
        if (!call || !call.call_id.trim() || binding.expiresAt <= Date.now())
          return 0;
        const limit = Math.min(callLimit, call.voice_destinations_limit);
        const granted = Math.max(
          0,
          Math.min(requested, limit - call.voice_destinations_used),
        );
        if (!granted && limit === call.voice_destinations_limit) return 0;

        const charge = await tx.query(
          `UPDATE crm.phase1_call_sessions
           SET voice_destinations_used = voice_destinations_used + $2,
               voice_destinations_limit = $3
           WHERE call_id = $1`,
          [call.call_id, granted, limit],
        );
        return charge.rowCount === 1 ? granted : 0;
      });
    } catch {
      // Includes an unknown COMMIT outcome. Never retry or refund here.
      return 0;
    }
  }
}
