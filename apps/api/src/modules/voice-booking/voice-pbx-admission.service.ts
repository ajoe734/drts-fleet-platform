import { Injectable, Logger } from "@nestjs/common";
import * as jwt from "jsonwebtoken";

import { ApiRequestError } from "../../common/api-envelope";
import type { BootstrapRequestIdentity } from "../../common/auth";
import { VOICE_CAPABILITY_ISSUE_SCOPE } from "../../common/auth/voice-capability.service";
import {
  JwtKeyAlgorithmMismatchError,
  JwtKeyRetiredError,
  JwtUnknownKeyError,
  SigningKeyRing,
} from "../../common/auth/signing-key-ring";
import { VoiceBookingRepository } from "./voice-booking.repository";
import {
  VoiceLineScopeService,
  type TrustedCallAdmission,
} from "./voice-line-scope.service";

export interface PbxTrustedCallAdmission extends TrustedCallAdmission {
  /** The stable identity of the call ATTEMPT itself (Asterisk's own
   * channel id for the inbound carrier leg) -- distinct from
   * `providerAccountId`/`dnis`, which only identify the trunk/line a call
   * reached, not which specific call this is. Required so a retried
   * admission request for the exact same call (an ARI controller restart,
   * a timed-out HTTP call retried) resolves to the SAME durable admission
   * record/session id instead of minting an unrelated new one. */
  providerCallId: string;
}

/**
 * UV-PBX-002 / SD §4.1 step 2 + §4.3: the real call-authority issuer the
 * ARI controller (apps/voice-media-worker/src/pbx/stasis-call-controller.ts)
 * uses to turn a trusted PJSIP trunk/account + DID admission fact into a
 * token `MediaWorkerServer.POST /sessions`'s `VoiceCallAuthorityVerifier`
 * boundary (apps/voice-media-worker/src/server/call-authority.ts) accepts.
 *
 * The token audience/claims shape is deliberately distinct from both
 * `JwtIdentityPayload` (control-plane auth) and `VoiceCapabilityTokenClaims`
 * (`voice-tool-gateway`, SD §4.2 stage 2) -- this is a THIRD, narrower
 * trust boundary (admission/finalize authority for exactly one media-worker
 * session), reusing only the signing infrastructure (`SigningKeyRing`), not
 * those schemas.
 */
export const VOICE_PBX_CALL_AUTHORITY_AUDIENCE =
  "voice-pbx-call-authority" as const;
const DEFAULT_ISSUER = "drts_voice_pbx_admission_issuer";
/** Generous enough to outlive a long call; `MediaWorkerServer` itself fences
 * replay/reuse of the token via its own per-session grant/epoch machinery
 * (`VoiceMediaSessionAuthority`) -- this TTL only bounds how long an
 * UNCONSUMED token stays presentable at all. */
const DEFAULT_TOKEN_TTL_SECONDS = 600;

export type VoicePbxCallAuthorityOperation = "admit" | "finalize";

export interface VoicePbxRecordingScope {
  brandId: string;
  callId: string;
  recordingId: string;
  legId: string;
}

export interface VoicePbxCallAuthorityTokenClaims {
  iss: string;
  aud: typeof VOICE_PBX_CALL_AUTHORITY_AUDIENCE;
  exp: number;
  iat: number;
  principalId: string;
  sessionId: string;
  epoch: number;
  operation: VoicePbxCallAuthorityOperation;
  scope?: VoicePbxRecordingScope | undefined;
}

/** Structurally the same shape `apps/voice-media-worker/src/server/
 * call-authority.ts`'s `VoiceCallAuthorityClaims` expects -- kept as a
 * separate local type (rather than importing across the app boundary) since
 * this service has no dependency on the voice-media-worker package. */
export interface VoicePbxCallAuthorityClaims {
  principalId: string;
  sessionId: string;
  epoch: number;
  scope?: VoicePbxRecordingScope | undefined;
}

export interface VoicePbxCallAdmissionResult {
  sessionId: string;
  callAuthorityToken: string;
  epoch: number;
  expiresIn: number;
  lineBindingId: string;
  brandId: string;
}

function rejected(
  code: string,
  message: string,
  details?: Record<string, unknown>,
): ApiRequestError {
  return new ApiRequestError(401, code, message, details);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

const RECORDING_SCOPE_KEYS: ReadonlySet<string> = new Set([
  "brandId",
  "callId",
  "recordingId",
  "legId",
]);

/** `undefined` means "no scope was present at all" (a valid, not-recording
 * -eligible token); `null` means "a scope-shaped value was present but is
 * malformed/forged" -- the two must never be conflated, or a forged partial
 * scope could silently become "no scope required." */
function parseRecordingScope(
  input: unknown,
): VoicePbxRecordingScope | undefined | null {
  if (input === undefined) return undefined;
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    return null;
  }
  const record = input as Record<string, unknown>;
  const keys = Object.keys(record);
  if (
    keys.length !== RECORDING_SCOPE_KEYS.size ||
    !keys.every((key) => RECORDING_SCOPE_KEYS.has(key))
  ) {
    return null;
  }
  if (
    !isNonEmptyString(record.brandId) ||
    !isNonEmptyString(record.callId) ||
    !isNonEmptyString(record.recordingId) ||
    !isNonEmptyString(record.legId)
  ) {
    return null;
  }
  return {
    brandId: record.brandId,
    callId: record.callId,
    recordingId: record.recordingId,
    legId: record.legId,
  };
}

const CLAIM_KEYS: ReadonlySet<string> = new Set([
  "iss",
  "aud",
  "exp",
  "iat",
  "principalId",
  "sessionId",
  "epoch",
  "operation",
  "scope",
]);

/**
 * Manually validates a decoded JWT payload against the exact claims shape
 * this issuer mints -- deliberately not a schema library (this app has no
 * `zod` dependency of its own; the existing `VoiceCapabilityService`
 * pattern this mirrors only ever consumes pre-built schemas already
 * exported by `@drts/contracts`, which this narrower, local token type has
 * no reason to extend). Rejects any payload carrying a field this issuer
 * never mints (the manual equivalent of a strict schema's "no unknown
 * keys") so an injected/forged extra claim fails closed instead of being
 * silently carried through.
 */
function parseCallAuthorityTokenClaims(
  payload: unknown,
): VoicePbxCallAuthorityTokenClaims | null {
  if (typeof payload !== "object" || payload === null || Array.isArray(payload)) {
    return null;
  }
  const record = payload as Record<string, unknown>;
  const keys = Object.keys(record);
  if (!keys.every((key) => CLAIM_KEYS.has(key))) return null;
  if (!isNonEmptyString(record.iss)) return null;
  if (record.aud !== VOICE_PBX_CALL_AUTHORITY_AUDIENCE) return null;
  if (typeof record.exp !== "number") return null;
  if (typeof record.iat !== "number") return null;
  if (!isNonEmptyString(record.principalId)) return null;
  if (!isNonEmptyString(record.sessionId)) return null;
  if (
    typeof record.epoch !== "number" ||
    !Number.isInteger(record.epoch) ||
    record.epoch <= 0
  ) {
    return null;
  }
  if (record.operation !== "admit" && record.operation !== "finalize") {
    return null;
  }
  const scope = parseRecordingScope(record.scope);
  if (scope === null) return null;

  return {
    iss: record.iss,
    aud: VOICE_PBX_CALL_AUTHORITY_AUDIENCE,
    exp: record.exp,
    iat: record.iat,
    principalId: record.principalId,
    sessionId: record.sessionId,
    epoch: record.epoch,
    operation: record.operation,
    ...(scope !== undefined ? { scope } : {}),
  };
}

/**
 * Issues and verifies the call-authority token that binds an ARI-admitted
 * PBX call to exactly one `MediaWorkerServer` session. `admitCall` is the
 * ONLY path that mints one, and it does so strictly from
 * `VoiceLineScopeService.resolveLineScope` (SD §4.3's fail-closed trunk/DID
 * -> brand/scope resolution) -- never from a caller-declared ANI, header,
 * or model field. `verifyCallAuthorityToken` is the production
 * implementation of the previously-unimplemented `VoiceCallAuthorityVerifier`
 * boundary (apps/voice-media-worker has no DB/signing-key access of its
 * own, so it resolves a presented token through this service over the
 * network rather than verifying offline -- see
 * apps/voice-media-worker/src/pbx/pbx-call-authority-verifier.ts).
 */
@Injectable()
export class VoicePbxAdmissionService {
  private readonly logger = new Logger(VoicePbxAdmissionService.name);

  constructor(
    private readonly lineScope: VoiceLineScopeService,
    private readonly repository: VoiceBookingRepository,
  ) {}

  private getIssuer(): string {
    return process.env.VOICE_PBX_ADMISSION_ISSUER?.trim() || DEFAULT_ISSUER;
  }

  /**
   * `identity` must already be an authenticated `actorType=system` workload
   * principal holding `voice:capability:issue` (the same scope every
   * other worker-to-API bootstrap route here already requires) -- the ARI
   * controller's own workload identity, verified by the standard stage-1
   * guard before this is ever called. This method never accepts a
   * client-declared actor, and an authenticated-but-unscoped workload is
   * rejected just as closed as an unauthenticated one: holding a valid
   * identity token is not by itself evidence of entitlement to mint call
   * authority. `admission` must likewise already be resolved by the
   * caller from Asterisk's own verified channel identity (the matched
   * PJSIP endpoint name, the Stasis `EXTEN` dialplan argument, and the
   * channel's own id as `providerCallId`), never from a caller-presented
   * SIP header or request field: there is nothing in
   * `PbxTrustedCallAdmission` for a spoofed/hidden ANI, cross-tenant
   * header, or unknown peer to influence, and
   * `VoiceLineScopeService.resolveLineScope` fails closed (never guesses)
   * on zero or more than one match.
   *
   * Durably idempotent on `(providerAccountId, providerCallId)` via
   * `VoiceBookingRepository.insertCallAdmission`'s own unique index
   * (`uq_voice_call_admission_provider`) -- a retried admission request
   * for the exact same call, from ANY service instance, always resolves
   * to the SAME ledger row and therefore the SAME session id this method
   * returns, never a fresh/unrelated one. The minted `sessionId` is this
   * ledger row's own `admissionId`, not a `voice.session` row id: no
   * production path creates `voice.session` rows yet (SD §4.1 step 2's
   * own real session persistence remains a separate, still-missing piece
   * -- apps/api has no application-code write path to `voice.session` at
   * all today), so `voice.call_admission.voice_session_id` is left
   * unset here rather than populated with a value that would violate its
   * own foreign key.
   */
  async admitCall(
    identity: BootstrapRequestIdentity | null | undefined,
    admission: PbxTrustedCallAdmission,
  ): Promise<VoicePbxCallAdmissionResult> {
    if (!identity || identity.actorType !== "system") {
      throw new ApiRequestError(
        403,
        "VOICE_PBX_INVALID_ACTOR",
        "PBX call admission may only be requested by an authenticated workload service principal (actorType=system).",
      );
    }
    if (!identity.scopes?.includes(VOICE_CAPABILITY_ISSUE_SCOPE)) {
      throw new ApiRequestError(
        403,
        "VOICE_PBX_INVALID_ACTOR",
        `Workload principal is missing the '${VOICE_CAPABILITY_ISSUE_SCOPE}' scope required to request PBX call admission.`,
      );
    }
    const principalId = identity.principalId ?? identity.actorId;
    if (!principalId) {
      throw new ApiRequestError(
        403,
        "VOICE_PBX_INVALID_ACTOR",
        "Workload principal has no resolvable principalId/actorId to bind this call's authority to.",
      );
    }

    const resolved = await this.lineScope.resolveLineScope(admission);

    const admissionRecord = await this.repository.insertCallAdmission({
      providerAccountId: admission.providerAccountId,
      providerCallId: admission.providerCallId,
      receivedAt: new Date().toISOString(),
      lineBindingId: resolved.lineBinding.lineBindingId,
      brandId: resolved.resourceScope.brandId,
      outcome: "admitted",
    });
    const sessionId = admissionRecord.admissionId;

    // Every call id is admitted at most once (the ledger's own unique
    // index enforces that); a fixed epoch of 1 is always correct here --
    // there is no earlier call for this exact session id whose authority
    // a later admission could ever need to supersede (unlike
    // `VoiceMediaSessionAuthority`'s general session-id-reuse fencing,
    // which this still composes with on the media-worker side).
    const epoch = 1;
    const ttlSeconds = Number(
      process.env.VOICE_PBX_CALL_AUTHORITY_TTL_SECONDS ??
        DEFAULT_TOKEN_TTL_SECONDS,
    );

    const token = this.signToken({
      principalId,
      sessionId,
      epoch,
      operation: "admit",
      ttlSeconds,
    });

    this.logger.log(
      `PBX call admitted: providerAccountId=${admission.providerAccountId} providerCallId=${admission.providerCallId} dnis=${admission.dnis} -> sessionId=${sessionId} lineBindingId=${resolved.lineBinding.lineBindingId}`,
    );

    return {
      sessionId,
      callAuthorityToken: token,
      epoch,
      expiresIn: ttlSeconds,
      lineBindingId: resolved.lineBinding.lineBindingId,
      brandId: resolved.resourceScope.brandId,
    };
  }

  private signToken(params: {
    principalId: string;
    sessionId: string;
    epoch: number;
    operation: VoicePbxCallAuthorityOperation;
    ttlSeconds: number;
    scope?: VoicePbxCallAuthorityClaims["scope"];
  }): string {
    const issuedAtSeconds = Math.floor(Date.now() / 1000);
    const claims: VoicePbxCallAuthorityTokenClaims = {
      iss: this.getIssuer(),
      aud: VOICE_PBX_CALL_AUTHORITY_AUDIENCE,
      exp: issuedAtSeconds + params.ttlSeconds,
      iat: issuedAtSeconds,
      principalId: params.principalId,
      sessionId: params.sessionId,
      epoch: params.epoch,
      operation: params.operation,
      ...(params.scope ? { scope: params.scope } : {}),
    };

    const activeKey = new SigningKeyRing().getActiveSigningKey();
    return jwt.sign(claims, activeKey.signKey, {
      algorithm: activeKey.algorithm,
      keyid: activeKey.kid,
    });
  }

  /**
   * Checks signature, issuer, `aud`, and expiry, re-parses the payload
   * against the strict claims schema (so an injected/forged extra field
   * fails closed instead of being silently carried through), and THEN
   * checks the token was actually granted for `operation` -- a genuine,
   * unexpired, correctly-signed token minted for a different operation
   * (e.g. an admission-only token presented for `finalize`) is rejected
   * here even though every other check passes, per
   * `VoiceCallAuthorityVerifier.verifySessionAuthority`'s own contract.
   */
  verifyCallAuthorityToken(
    token: string,
    operation: VoicePbxCallAuthorityOperation,
  ): VoicePbxCallAuthorityClaims {
    if (!token || typeof token !== "string") {
      throw rejected(
        "VOICE_PBX_CALL_AUTHORITY_INVALID",
        "Missing PBX call-authority token.",
      );
    }

    let decoded: { header?: { alg?: string; kid?: string } } | null;
    try {
      decoded = jwt.decode(token, { complete: true }) as {
        header?: { alg?: string; kid?: string };
      } | null;
    } catch {
      throw rejected(
        "VOICE_PBX_CALL_AUTHORITY_INVALID",
        "PBX call-authority token is malformed.",
      );
    }

    const algorithm = decoded?.header?.alg?.toUpperCase();
    if (!algorithm || algorithm === "NONE") {
      throw rejected(
        "VOICE_PBX_CALL_AUTHORITY_INVALID",
        "PBX call-authority token has an unacceptable algorithm.",
      );
    }

    let verifyKeyInfo;
    try {
      verifyKeyInfo = new SigningKeyRing().resolveVerifyKey(
        decoded?.header?.kid,
        algorithm,
      );
    } catch (err) {
      if (
        err instanceof JwtKeyRetiredError ||
        err instanceof JwtUnknownKeyError ||
        err instanceof JwtKeyAlgorithmMismatchError
      ) {
        throw rejected(
          "VOICE_PBX_CALL_AUTHORITY_INVALID",
          "PBX call-authority token signing key is not valid.",
          { reason: err.name },
        );
      }
      throw rejected(
        "VOICE_PBX_CALL_AUTHORITY_INVALID",
        "PBX call-authority token signing key could not be resolved.",
      );
    }

    let payload: jwt.JwtPayload;
    try {
      payload = jwt.verify(token, verifyKeyInfo.verifyKey, {
        algorithms: [verifyKeyInfo.algorithm],
        audience: VOICE_PBX_CALL_AUTHORITY_AUDIENCE,
        issuer: this.getIssuer(),
      }) as jwt.JwtPayload;
    } catch (err) {
      if (err instanceof jwt.TokenExpiredError) {
        throw new ApiRequestError(
          401,
          "VOICE_PBX_CALL_AUTHORITY_EXPIRED",
          "PBX call-authority token has expired.",
        );
      }
      throw rejected(
        "VOICE_PBX_CALL_AUTHORITY_INVALID",
        "PBX call-authority token signature/claims are invalid.",
      );
    }

    const parsed = parseCallAuthorityTokenClaims(payload);
    if (!parsed) {
      this.logger.warn(
        "PBX call-authority token failed strict claims validation.",
      );
      throw rejected(
        "VOICE_PBX_CALL_AUTHORITY_INVALID",
        "PBX call-authority token payload does not match the expected shape.",
      );
    }

    if (parsed.operation !== operation) {
      throw new ApiRequestError(
        403,
        "VOICE_PBX_CALL_AUTHORITY_OPERATION_MISMATCH",
        `PBX call-authority token was not granted for operation '${operation}'.`,
      );
    }

    return {
      principalId: parsed.principalId,
      sessionId: parsed.sessionId,
      epoch: parsed.epoch,
      scope: parsed.scope,
    };
  }
}
