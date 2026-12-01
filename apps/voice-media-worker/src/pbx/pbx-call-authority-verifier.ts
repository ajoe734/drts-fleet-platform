import {
  VoiceCallAuthorityError,
  type VoiceCallAuthorityClaims,
  type VoiceCallAuthorityOperation,
  type VoiceCallAuthorityVerifier,
} from "../server/call-authority";

/**
 * Resolves and validates one call-authority token by delegating to
 * apps/api's `VoicePbxAdmissionService.verifyCallAuthorityToken` (exposed
 * at `POST /callcenter/voice/pbx/call-authority/verify`) -- this worker
 * has no DB or signing-key material of its own (see
 * `../server/call-authority.ts`'s own doc: "No production implementation
 * is wired into this worker today"), so it cannot verify a token offline.
 * `verify` is injected rather than hard-coded to a concrete HTTP client so
 * tests can exercise this boundary's own fail-closed behavior (missing
 * token, verifier throwing/rejecting, wrong-shaped response) against a
 * synthetic double, without a real network call or apps/api process.
 */
export class PbxCallAuthorityVerifier implements VoiceCallAuthorityVerifier {
  constructor(
    private readonly verify: (
      token: string,
      operation: VoiceCallAuthorityOperation,
    ) => Promise<VoiceCallAuthorityClaims>,
  ) {}

  async verifySessionAuthority(
    token: string,
    operation: VoiceCallAuthorityOperation,
  ): Promise<VoiceCallAuthorityClaims> {
    if (!token) {
      throw new VoiceCallAuthorityError(
        "VOICE_PBX_CALL_AUTHORITY_TOKEN_REQUIRED",
        "A call-authority token is required.",
      );
    }
    try {
      return await this.verify(token, operation);
    } catch (err) {
      if (err instanceof VoiceCallAuthorityError) throw err;
      throw new VoiceCallAuthorityError(
        "VOICE_PBX_CALL_AUTHORITY_DENIED",
        err instanceof Error ? err.message : String(err),
      );
    }
  }
}

/**
 * The real network wiring for `main()` (apps/voice-media-worker/src/server.ts):
 * calls apps/api's verify route using the same shared operations key
 * convention every other worker-to-API call in this app already uses.
 * Returns `undefined` (not a verifier) when unconfigured, matching the
 * established fail-closed-unless-configured convention
 * `composeVoiceMediaProviders`/`createVoiceApiClient` already use --
 * `MediaWorkerServer` already refuses `/sessions`/`/recording/finalize`
 * outright when no verifier is composed at all.
 */
export function createPbxCallAuthorityVerifierFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): PbxCallAuthorityVerifier | undefined {
  const baseUrl = env.VOICE_PBX_ADMISSION_API_BASE_URL?.trim();
  const internalKey = env.VOICE_PBX_ADMISSION_API_KEY?.trim();
  if (!baseUrl || !internalKey) return undefined;

  return new PbxCallAuthorityVerifier(async (token, operation) => {
    const response = await fetch(
      `${baseUrl.replace(/\/$/, "")}/callcenter/voice/pbx/call-authority/verify`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${internalKey}`,
        },
        body: JSON.stringify({ token, operation }),
      },
    );
    if (!response.ok) {
      throw new VoiceCallAuthorityError(
        "VOICE_PBX_CALL_AUTHORITY_DENIED",
        `PBX call-authority verification failed with HTTP ${response.status}`,
      );
    }
    const body = (await response.json()) as {
      data?: { claims?: VoiceCallAuthorityClaims };
    };
    const claims = body.data?.claims;
    if (!claims?.sessionId || !claims.principalId) {
      throw new VoiceCallAuthorityError(
        "VOICE_PBX_CALL_AUTHORITY_DENIED",
        "PBX call-authority verification response did not include valid claims.",
      );
    }
    return claims;
  });
}
