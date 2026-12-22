import { createHash, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";

import { Injectable, Logger, Optional } from "@nestjs/common";
import * as jwt from "jsonwebtoken";
import type {
  VoiceCapabilityTokenClaims,
  VoiceCapabilityTokenEnvelope,
  VoiceVerificationMethod,
} from "@drts/contracts";

import { ApiRequestError } from "../../common/api-envelope";
import { PassengerOtpService } from "../passenger-app/otp/passenger-otp.service";
import { availableVoiceIdentityMethods } from "./voice-identity-otp-delivery";
import type { BootstrapRequestIdentity } from "../../common/auth";
import {
  VOICE_CAPABILITY_ISSUE_SCOPE,
  VoiceCapabilityService,
} from "../../common/auth/voice-capability.service";
import {
  JwtKeyAlgorithmMismatchError,
  JwtKeyRetiredError,
  JwtUnknownKeyError,
  SigningKeyRing,
} from "../../common/auth/signing-key-ring";
import {
  PBX_RECORDING_CONSENT,
  PBX_RECORDING_EVIDENCE_SOURCE,
  PBX_RECORDING_NOTICE,
} from "./voice-evidence.service";
import {
  VoiceBookingRepository,
  type VoiceQueryExecutor,
} from "./voice-booking.repository";
import {
  VoiceLineScopeService,
  type ResolvedVoiceLineScope,
  type TrustedCallAdmission,
} from "./voice-line-scope.service";

import { VoicePolicyService } from "./voice-policy.service";

export interface PbxTrustedCallAdmission extends TrustedCallAdmission {
  /** The stable identity of the call ATTEMPT itself (Asterisk's own
   * channel id for the inbound carrier leg) -- distinct from
   * `providerAccountId`/`dnis`, which only identify the trunk/line a call
   * reached, not which specific call this is. Required so a retried
   * admission request for the exact same call (an ARI controller restart,
   * a timed-out HTTP call retried) resolves to the SAME durable admission
   * record/session id instead of minting an unrelated new one. */
  providerCallId: string;
  /** Optional, unverified Stasis CALLERID(num). Never a routing or identity grant. */
  assertedCallerPhone?: string;
}

/** Match voice contact syntax without coercion or guessing a country code.
 * An all-zero placeholder or invalid international prefix is not dialable. */
function callerPhoneOrUnknown(phone: unknown): string {
  return typeof phone === "string" &&
    /^\+?\d{8,15}$/.test(phone) &&
    !/^(?:\+0|0+$)/.test(phone)
    ? phone
    : "unknown";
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
const MAX_RECORDING_CONSENT_ANSWER_WINDOW_MS = 60_000;

/**
 * The server-side-configured "approved published route profile" admitCall
 * pins every new session to (SD §9.1/§15.2 item 5: route profile version is
 * immutable once pinned to a session). Deliberately never derived from
 * `VoiceLineBindingRecord.operatingProfileId` -- that is an opaque
 * carrier/ops label on the trunk/DID binding, not a `voice.route_profile`
 * primary key. Overridable via env for an operator to point at a different
 * approved version without a code change -- `ensureRouteProfile` below only
 * ever READS this exact (id, version) pair; it never publishes one itself
 * (SD §9.1: a route profile is an already-published, immutable version --
 * publishing a new one is a separate, deliberate operator action, out of
 * this admission path's authority). A deployment that has never durably
 * published this (id, version) into `voice.route_profile` fails every new
 * admission closed rather than silently minting an empty placeholder.
 */
const DEFAULT_ROUTE_PROFILE_ID = "00000000-0000-4000-8000-000000000001";
const DEFAULT_ROUTE_PROFILE_VERSION = 1;

type VoiceCallAdmissionLedgerRow = {
  admission_id: string;
  provider_account_id: string;
  provider_call_id: string;
  line_binding_id: string | null;
  brand_id: string | null;
  outcome: "admitted" | "overflow" | "failed";
  voice_session_id: string | null;
};

/** The full identity/scope facts of an admitted `voice.session` row that
 * both this service's own admit/finalize JWT (`epoch`) and the real
 * `voice-tool-gateway` line capability (`routeProfileVersion`/`leaseEpoch`,
 * minted via the existing `VoiceCapabilityService.issue`) must be bound
 * to -- never guessed from the admission request or this process's current
 * config, since a resend of an already-admitted call must keep the version/
 * epoch that call was actually pinned to, not whatever is configured now. */
interface AdmittedSessionIdentity {
  sessionId: string;
  /** `voice.session.call_id`, the row's own already-fixed FK to
   * `crm.phase1_call_sessions` -- reusing an existing session must always
   * carry this value forward verbatim (never a freshly `deriveCallId`'d
   * one), or a second, unlinked CRM call row ends up fighting the real
   * one over the same session. */
  callId: string;
  resourceScopeId: string;
  lineBindingId: string;
  routeProfileVersion: number;
  leaseEpoch: number;
  /** UV-REC-002: the pinned route profile's own `recording_policy` jsonb,
   * read back by `readRouteProfileRecordingPolicy` -- absent (`undefined`)
   * only transiently, between `findVoiceSessionByProviderCall`/
   * `createOrReuseVoiceSession`'s own row-mapping and the explicit
   * `readRouteProfileRecordingPolicy` call every return path in
   * `createSessionAndAttachLedger`/`validateLinkedSession` makes before
   * handing this back to `admitCall`. */
  recordingPolicy?: unknown;
}

export type VoicePbxCallAuthorityOperation = "admit" | "finalize";

export interface VoicePbxRecordingScope {
  brandId: string;
  callId: string;
  recordingId: string;
  legId: string;
}

interface PbxConsentGrantRow {
  call_id: string;
  brand_id: string;
  provider_account_id: string;
  line_binding_id: string;
  leg_id: string;
  recording_policy: VoiceRecordingEligibilityPolicy;
  notice: Record<string, unknown>;
  consent: Record<string, unknown>;
  notice_at: Date | string;
  consent_at: Date | string;
  notice_sequence?: number | string;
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
  /** Canonical carrier leg for this session. An unknown or retired binding
   * does not carry recording authority. */
  carrierLegId?: string;
  /** The same `voice-tool-gateway` capability every other authenticated
   * workload call site mints via `VoiceCapabilityService.issue`/
   * `VoiceCapabilityGuard` -- bound to this call's real, canonical
   * `voice.session` row (`sessionId`), its current `resourceScopeId`,
   * `routeProfileVersion`, and `leaseEpoch`. A normal PBX call must reach
   * admission with a capability the existing issuer/guard pair actually
   * verifies, not just the narrower admit/finalize `callAuthorityToken`
   * this service mints for its own media-worker-session boundary. */
  lineCapability: VoiceCapabilityTokenEnvelope;
  /** UV-REC-002: `resolveRecordingEligibility`'s decision for this exact
   * call, re-derived fresh on every `admitCall` (including a retried
   * admission for an already-admitted call) from the session's pinned
   * route-profile `recording_policy` and the currently-resolved line/
   * tenant scope -- never persisted, since both inputs are themselves
   * already immutable/fixed for a given session. `true` only when the
   * policy is enabled, carries non-empty consent/disclosure evidence, its
   * scope allow-lists this call's brand/line/provider leg, and the current
   * time is inside its effective window; otherwise `false`, matching the
   * worker's default-deny recording posture. */
  recordingEligible: boolean;
  recordingNotice?: VoicePbxRecordingNoticeAsset;
  /** The real `availableVoiceIdentityMethods(this.passengerOtpService)`
   * result -- the same injected `PassengerOtpService` instance
   * `VoiceBookingController`/`VoiceDomainToolPorts` already use, so review
   * demo mode (`ReviewSmsPort`, selected by `PassengerAppModule`'s
   * `SMS_PORT` factory) and every other adapter-selection branch are
   * reflected exactly as the LLM-facing `providers()` gate sees them --
   * never a raw-env reconstruction that could drift from the actual DI'd
   * adapter. Re-derived fresh on every `admitCall`, never cached or
   * persisted. The media worker's realtime duplex session threads this into
   * `getRealtimeVoiceTools`/`buildProviderToolCatalog`'s own
   * `availableVerificationMethods` option so `begin_identity_verification`
   * never advertises a method with no currently-reachable delivery
   * channel. */
  availableVerificationMethods: readonly VoiceVerificationMethod[];
}

/** UV-REC-002: the `voice.route_profile.recording_policy` shape a
 * published route profile must carry for `admitCall` to ever hand the
 * media worker a recording-eligible admission. Deliberately strict and
 * fully explicit -- every field below must be present and well-formed, or
 * the call proceeds normally with zero recording:
 *
 * - `enabled`: the operator's own on/off switch for this published version.
 * - `consentEvidenceRef`/`disclosureTextVersion`: non-empty references to
 *   the durable compliance approval and the IVR disclosure script version
 *   that approval covers -- the evidence that recording under this exact
 *   published policy was reviewed and disclosed, not a live per-call
 *   consent check (there is no caller interaction yet at admission time).
 * - `scope`: explicit allow-lists (never an implicit wildcard) binding the
 *   policy to the brand/provider-trunk/line combinations it was actually
 *   approved for -- a policy approved for one brand must never silently
 *   apply to another just because both happen to share a published route
 *   profile version.
 * - `effectiveFrom`/`expiresAt`: the policy's own validity window. A
 *   request before `effectiveFrom` ("out of order" relative to the
 *   policy's own publication intent) and one at/after `expiresAt`
 *   ("expired") are both refused the same way.
 */
interface VoicePbxRecordingNoticeAsset {
  audioSha256: string;
  format: "ulaw" | "alaw" | "slin16";
  expectedDigit: string;
  consentEvidenceRef: string;
  disclosureTextVersion: string;
  pairedDisclosure?: { audioSha256: string; format: "ulaw" };
}

function readRecordingNoticeAsset(
  value: unknown,
): VoicePbxRecordingNoticeAsset | undefined {
  if (!value || typeof value !== "object") return undefined;
  const policy = value as Partial<VoiceRecordingEligibilityPolicy>;
  const asset = policy.noticeAudio;
  if (
    !asset ||
    typeof asset !== "object" ||
    typeof asset.sha256 !== "string" ||
    !/^[a-f0-9]{64}$/.test(asset.sha256) ||
    (asset.format !== "ulaw" &&
      asset.format !== "alaw" &&
      asset.format !== "slin16") ||
    typeof asset.expectedDigit !== "string" ||
    !/^[0-9#*]$/.test(asset.expectedDigit) ||
    !isNonEmptyString(policy.consentEvidenceRef) ||
    !isNonEmptyString(policy.disclosureTextVersion)
  )
    return undefined;
  const paired = policy.pairedDisclosureAudio;
  const pairedDisclosure =
    paired?.format === "ulaw" &&
    asset.format === "ulaw" &&
    typeof paired.sha256 === "string" &&
    /^[a-f0-9]{64}$/.test(paired.sha256) &&
    paired.sha256 !== asset.sha256
      ? { audioSha256: paired.sha256, format: "ulaw" as const }
      : undefined;
  return {
    audioSha256: asset.sha256,
    format: asset.format,
    expectedDigit: asset.expectedDigit,
    consentEvidenceRef: policy.consentEvidenceRef,
    disclosureTextVersion: policy.disclosureTextVersion,
    ...(pairedDisclosure && { pairedDisclosure }),
  };
}

export interface VoiceRecordingEligibilityPolicy {
  enabled: boolean;
  consentEvidenceRef: string;
  disclosureTextVersion: string;
  noticeAudio?: { sha256: string; format: string; expectedDigit: string };
  pairedDisclosureAudio?: { sha256: string; format: string };
  scope: {
    brandIds: readonly string[];
    providerAccountIds: readonly string[];
    lineBindingIds: readonly string[];
  };
  effectiveFrom: string;
  expiresAt: string | null;
}

export interface VoiceRecordingEligibilityScope {
  brandId: string;
  providerAccountId: string;
  lineBindingId: string;
}

export type VoiceRecordingEligibilityReason =
  | "not_configured"
  | "disabled"
  | "malformed"
  | "scope_mismatch"
  | "not_yet_effective"
  | "expired";

export type VoiceRecordingEligibilityDecision =
  | { eligible: true }
  | { eligible: false; reason: VoiceRecordingEligibilityReason };

function parseRecordingPolicyIsoDate(value: unknown): Date | null {
  if (typeof value !== "string" || value.length === 0) return null;
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

function matchesRecordingScopeList(value: unknown, actual: string): boolean {
  return (
    Array.isArray(value) &&
    value.length > 0 &&
    value.every((entry) => isNonEmptyString(entry)) &&
    (value as string[]).includes(actual)
  );
}

/**
 * UV-REC-002: the single, pure decision point for whether an admitted PBX
 * call's line is eligible to offer recording -- deliberately fail-closed on
 * every unrecognized shape rather than defaulting to "record". `recording
 * Policy` is the exact `voice.route_profile.recording_policy` jsonb value
 * pinned to this call's session (via `readRouteProfileRecordingPolicy`);
 * `scope` is this call's own resolved brand/line/provider-leg facts
 * (`ResolvedVoiceLineScope`); `now` is injected so this stays a pure
 * function callers can test deterministically against fixed policy
 * windows.
 */
export function resolveRecordingEligibility(
  recordingPolicy: unknown,
  scope: VoiceRecordingEligibilityScope,
  now: Date,
): VoiceRecordingEligibilityDecision {
  if (
    recordingPolicy === null ||
    typeof recordingPolicy !== "object" ||
    Array.isArray(recordingPolicy)
  ) {
    return { eligible: false, reason: "malformed" };
  }
  const policy = recordingPolicy as Record<string, unknown>;
  if (Object.keys(policy).length === 0) {
    return { eligible: false, reason: "not_configured" };
  }
  if (policy.enabled !== true) {
    return { eligible: false, reason: "disabled" };
  }
  if (
    !isNonEmptyString(policy.consentEvidenceRef) ||
    !isNonEmptyString(policy.disclosureTextVersion)
  ) {
    return { eligible: false, reason: "malformed" };
  }
  const rawScope = policy.scope;
  if (
    rawScope === null ||
    typeof rawScope !== "object" ||
    Array.isArray(rawScope)
  ) {
    return { eligible: false, reason: "malformed" };
  }
  const scopeRecord = rawScope as Record<string, unknown>;
  if (
    !matchesRecordingScopeList(scopeRecord.brandIds, scope.brandId) ||
    !matchesRecordingScopeList(
      scopeRecord.providerAccountIds,
      scope.providerAccountId,
    ) ||
    !matchesRecordingScopeList(scopeRecord.lineBindingIds, scope.lineBindingId)
  ) {
    return { eligible: false, reason: "scope_mismatch" };
  }
  const effectiveFrom = parseRecordingPolicyIsoDate(policy.effectiveFrom);
  if (!effectiveFrom) {
    return { eligible: false, reason: "malformed" };
  }
  if (now.getTime() < effectiveFrom.getTime()) {
    return { eligible: false, reason: "not_yet_effective" };
  }
  if (policy.expiresAt !== null) {
    const expiresAt = parseRecordingPolicyIsoDate(policy.expiresAt);
    if (!expiresAt) {
      return { eligible: false, reason: "malformed" };
    }
    if (now.getTime() >= expiresAt.getTime()) {
      return { eligible: false, reason: "expired" };
    }
  }
  return { eligible: true };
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
  if (
    typeof payload !== "object" ||
    payload === null ||
    Array.isArray(payload)
  ) {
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
    private readonly capabilityIssuer: VoiceCapabilityService,
    // Normal Nest composition injects the shared process/line policy. Legacy
    // direct constructors still enforce the mandatory transactional global flag.
    @Optional()
    private readonly policy: VoicePolicyService = new VoicePolicyService(),
    /** `PassengerAppModule` is `@Global()` and already exports this to every
     * module in the app (see `VoiceBookingController`'s identical optional
     * injection); appended at the end, `@Optional()`, so existing direct
     * `new VoicePbxAdmissionService(...)` test constructions are unaffected
     * -- `availableVoiceIdentityMethods(undefined)` returns `[]`. */
    @Optional()
    private readonly passengerOtpService?: PassengerOtpService,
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
   * SIP header or request field. The optional caller number is excluded
   * from line resolution and the idempotency key, and
   * `VoiceLineScopeService.resolveLineScope` fails closed (never guesses)
   * on zero or more than one match.
   *
   * Durably idempotent on `(providerAccountId, providerCallId)`: a retried
   * admission request for the exact same call, from ANY service instance,
   * always resolves to the SAME `voice.session` row and therefore the SAME
   * session id this method returns, never a fresh/unrelated one. The
   * minted `sessionId` is the real `voice.session_id` -- the canonical
   * session `VoiceSessionService`/`VoiceCapabilityService` and every other
   * reader of `voice.session` already resolve against -- never the
   * `voice.call_admission` ledger row's own `admissionId` (that id has no
   * meaning outside this ledger and is rejected by `VoiceSessionService`
   * as `VOICE_SESSION_NOT_OWNER` the moment anything tries to read a real
   * session by it). All of the admission ledger read/validate, CRM call
   * row, `voice.session` row, durable route-profile row, and CRM-to-session
   * link writes happen in one transaction (`admitWithinTransaction`), so a
   * crash partway through never leaves the ledger pointing at a session
   * that was never actually committed, or vice versa.
   *
   * Fails closed, never minting a token, when an existing ledger row for
   * this exact call says anything other than `admitted` (e.g. a prior
   * `overflow`/`failed` outcome recorded by the kill-switch/queue-admission
   * path) or was recorded under a different line/tenant scope than the one
   * `VoiceLineScopeService.resolveLineScope` resolves right now -- a stale
   * or mismatched ledger record must never be reinterpreted as authority
   * to admit.
   */
  async admitCall(
    identity: BootstrapRequestIdentity | null | undefined,
    admission: PbxTrustedCallAdmission,
    idempotencyKey?: string,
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

    // Both explicit and legacy retries use the same durable provider-call
    // ledger. Validate the explicit key without caching short-lived authority
    // or skipping the current line and workload checks.
    if (
      idempotencyKey !== undefined &&
      idempotencyKey !== this.deriveCallId(admission)
    ) {
      throw new ApiRequestError(
        409,
        "VOICE_PBX_IDEMPOTENCY_KEY_MISMATCH",
        "The idempotency key does not match the provider call.",
      );
    }

    const resolved = await this.lineScope.resolveLineScope({
      providerAccountId: admission.providerAccountId,
      dnis: admission.dnis,
    });

    const { session, carrierLegId } = await this.repository.withTransaction(
      async (tx) => {
        const session = await this.admitWithinTransaction(
          tx,
          admission,
          resolved,
        );
        const carrierLegId = await this.ensureCarrierLeg(
          tx,
          session.sessionId,
          admission,
          resolved,
        );
        return { session, carrierLegId };
      },
    );

    // Every call id resolves to exactly one `voice.session` row (the
    // unique index on `(provider_account_id, provider_call_id)` enforces
    // that); a fixed epoch of 1 is always correct here -- there is no
    // earlier call for this exact session id whose authority a later
    // admission could ever need to supersede (unlike
    // `VoiceMediaSessionAuthority`'s general session-id-reuse fencing,
    // which this still composes with on the media-worker side).
    const epoch = 1;
    const ttlSeconds = Number(
      process.env.VOICE_PBX_CALL_AUTHORITY_TTL_SECONDS ??
        DEFAULT_TOKEN_TTL_SECONDS,
    );

    const token = this.signToken({
      principalId,
      sessionId: session.sessionId,
      epoch,
      operation: "admit",
      ttlSeconds,
    });

    // SD §4.2 stage 2, reused unmodified: a normal PBX call must leave
    // admission holding the same `voice-tool-gateway` capability every
    // other authenticated workload call site mints via
    // `VoiceCapabilityService.issue`, bound to this call's real canonical
    // session/scope/route-version/lease -- never a bespoke PBX-only
    // substitute `VoiceCapabilityGuard` would not accept.
    const lineCapability = this.capabilityIssuer.issue(identity, {
      voiceSessionId: session.sessionId,
      resourceScopeId: session.resourceScopeId,
      routeProfileVersion: session.routeProfileVersion,
      leaseEpoch: session.leaseEpoch,
      scopes: ["session_execute"] as const,
    });

    const recordingEligibility = carrierLegId
      ? resolveRecordingEligibility(
          session.recordingPolicy,
          {
            brandId: resolved.resourceScope.brandId,
            providerAccountId: resolved.lineBinding.providerAccountId,
            lineBindingId: resolved.lineBinding.lineBindingId,
          },
          new Date(),
        )
      : ({ eligible: false, reason: "carrier_leg_unavailable" } as const);
    const recordingNotice = recordingEligibility.eligible
      ? readRecordingNoticeAsset(session.recordingPolicy)
      : undefined;
    if (!recordingEligibility.eligible) {
      this.logger.log(
        `PBX call admitted without recording: reason=${recordingEligibility.reason}`,
      );
    }

    this.logger.log("PBX call admitted.");

    return {
      sessionId: session.sessionId,
      callAuthorityToken: token,
      epoch,
      expiresIn: ttlSeconds,
      lineBindingId: resolved.lineBinding.lineBindingId,
      brandId: resolved.resourceScope.brandId,
      ...(carrierLegId ? { carrierLegId } : {}),
      lineCapability,
      recordingEligible: recordingEligibility.eligible,
      ...(recordingNotice ? { recordingNotice } : {}),
      availableVerificationMethods: availableVoiceIdentityMethods(
        this.passengerOtpService,
      ),
    };
  }

  private async ensureCarrierLeg(
    tx: VoiceQueryExecutor,
    voiceSessionId: string,
    admission: PbxTrustedCallAdmission,
    resolved: ResolvedVoiceLineScope,
  ): Promise<string | undefined> {
    const identity = [
      admission.providerAccountId,
      admission.providerCallId,
      voiceSessionId,
    ];
    const readActiveLeg = async (): Promise<string | undefined> => {
      const existing = await tx.query<{ leg_id: string }>(
        `SELECT leg_id FROM voice.call_leg
         WHERE provider_account_id = $1 AND provider_leg_id = $2
           AND voice_session_id = $3 AND leg_role = 'inbound_carrier'
           AND ended_at IS NULL FOR SHARE`,
        identity,
      );
      return existing.rows[0]?.leg_id;
    };
    // The durable session alone does not prove an in-flight carrier call.
    // Only its own active leg may bypass the new-call stop gate. A missing,
    // foreign or retired leg must not mint fresh authority (or be recreated)
    // while admission is stopped or the shared state cannot be read.
    const activeLegId = await readActiveLeg();
    if (activeLegId) return activeLegId;
    await this.policy.assertPbxAdmissionAllowed(tx, {
      brandId: resolved.resourceScope.brandId,
      lineId: resolved.lineBinding.lineBindingId,
      dnis: admission.dnis,
    });
    const inserted = await tx.query<{ leg_id: string }>(
      `INSERT INTO voice.call_leg
        (provider_account_id, provider_leg_id, voice_session_id, leg_role, started_at)
       VALUES ($1, $2, $3, 'inbound_carrier', clock_timestamp())
       ON CONFLICT (provider_account_id, provider_leg_id) DO NOTHING
       RETURNING leg_id`,
      identity,
    );
    if (inserted.rows[0]) return inserted.rows[0].leg_id;

    // A separate statement can see an insertion which won the concurrent
    // conflict. Scope, role and live status are immutable for a replay.
    return readActiveLeg();
  }

  private getRouteProfileId(): string {
    return (
      process.env.VOICE_PBX_ROUTE_PROFILE_ID?.trim() || DEFAULT_ROUTE_PROFILE_ID
    );
  }

  private getRouteProfileVersion(): number {
    const parsed = Number(process.env.VOICE_PBX_ROUTE_PROFILE_VERSION);
    return Number.isInteger(parsed) && parsed > 0
      ? parsed
      : DEFAULT_ROUTE_PROFILE_VERSION;
  }

  /** `crm.phase1_call_sessions.call_id` is a single global namespace (its
   * own PK), unlike `voice.call_admission`/`voice.session`'s pairwise
   * unique index on `(providerAccountId, providerCallId)` -- a plain
   * concatenation truncated to fit the column would let two legally
   * distinct provider tuples collapse onto the same CRM call row the
   * instant `providerCallId` alone is long enough to push the account
   * prefix past the truncation point. Hashing the WHOLE tuple instead
   * keeps every legally distinct `(providerAccountId, providerCallId)`
   * pair on its own CRM row regardless of either field's length, while
   * staying deterministic (a retried admission for the exact same call
   * must derive the exact same `call_id` every time). */
  private deriveCallId(admission: PbxTrustedCallAdmission): string {
    return createHash("sha256")
      .update(`${admission.providerAccountId}\u0000${admission.providerCallId}`)
      .digest("hex");
  }

  /**
   * Reads back the exact (profileId, version) pair `getRouteProfileId`/
   * `getRouteProfileVersion` name -- NEVER publishes one. `voice.route_profile`
   * is an append-only table of already-published, immutable versions (SD
   * §9.1); deciding what counts as "approved" and publishing it durably is
   * a separate, deliberate operator action (outside this admission path's
   * authority), not something a call admission request gets to conjure up
   * on demand with an empty model/default-language placeholder the moment
   * the configured version happens not to exist yet. A deployment whose
   * configured (profileId, version) was never actually published fails
   * every NEW admission closed here; an already-admitted call's own
   * previously-pinned version is never re-validated against this (SD
   * §15.2 item 5: immutable once pinned to a session).
   */
  private async ensureRouteProfile(
    tx: VoiceQueryExecutor,
  ): Promise<{ profileId: string; version: number }> {
    const profileId = this.getRouteProfileId();
    const version = this.getRouteProfileVersion();
    const result = await tx.query<{ profile_id: string; version: number }>(
      `
        SELECT profile_id, version FROM voice.route_profile
        WHERE profile_id = $1 AND version = $2
      `,
      [profileId, version],
    );
    if (!result.rows[0]) {
      throw new ApiRequestError(
        409,
        "VOICE_PBX_ROUTE_PROFILE_NOT_PUBLISHED",
        `Configured route profile (profileId=${profileId}, version=${version}) is not a durably published voice.route_profile version; refusing to admit a new call.`,
      );
    }
    return { profileId, version };
  }

  /** Reads the complete route-profile identity already pinned to this session. */
  private async readRouteProfileRecordingPolicy(
    tx: VoiceQueryExecutor,
    voiceSessionId: string,
  ): Promise<unknown> {
    const result = await tx.query<{ recording_policy: unknown }>(
      `
        SELECT profile.recording_policy
        FROM voice.session AS session
        JOIN voice.route_profile AS profile
          ON profile.profile_id = session.route_profile_id
         AND profile.version = session.route_profile_version
        WHERE session.voice_session_id = $1
      `,
      [voiceSessionId],
    );
    return result.rows[0]?.recording_policy ?? {};
  }

  /**
   * `voice.session.call_id` has a hard FK to `crm.phase1_call_sessions
   * (call_id)`, so that row must exist before the `voice.session` insert
   * below -- deliberately WITHOUT `record.voiceSessionId` populated yet
   * (that FK-closing link is written by `linkCrmCallToSession` only after
   * the `voice.session` row this call_id will point to actually exists;
   * see `V0088__voice_runtime_identity_linkage.sql`'s
   * `fk_phase1_call_sessions_voice_session`). The first committed caller
   * assertion wins, including "unknown". Neither a retry nor a competing
   * insert may replace it or backfill a previously hidden number.
   *
   * Returns `true` only when THIS call actually inserted the row (via
   * `RETURNING call_id`) -- `false` when `ON CONFLICT DO NOTHING` found one
   * already there. Callers that might later need to undo this exact
   * insert (a losing `voice.session` race, see `createSessionAndAttachLedger`)
   * must check this before ever deleting anything at `callId`: a `false`
   * means some OTHER, unrelated write already owns that row (it predates
   * this transaction, for whatever reason), and deleting it would destroy
   * real CRM data this call never created. */
  private async ensureCrmCallRow(
    tx: VoiceQueryExecutor,
    callId: string,
    assertedCallerPhone: string | undefined,
  ): Promise<boolean> {
    const now = new Date().toISOString();
    const result = await tx.query<{ call_id: string }>(
      `
        INSERT INTO crm.phase1_call_sessions (call_id, status, started_at, updated_at, record)
        VALUES ($1, 'active', now(), now(), $2::jsonb)
        ON CONFLICT (call_id) DO NOTHING
        RETURNING call_id
      `,
      [
        callId,
        JSON.stringify({
          callId,
          callType: "booking",
          callerPhone: callerPhoneOrUnknown(assertedCallerPhone),
          agentId: null,
          agentIdentityAnnounced: false,
          agentIdentityAnnouncedAt: null,
          status: "active",
          startedAt: now,
          endedAt: null,
          recordingId: null,
          providerRecordingRef: null,
          recordingUrl: null,
          linkedOrderId: null,
          linkedCaseNo: null,
          lastEtaQuotedMinutes: null,
          lastEtaQuotedAt: null,
          callbackTask: null,
          recordingState: "pending",
          flags: ["recording_pending"],
          sourceChannel: "voice_agent",
        }),
      ],
    );
    return Boolean(result.rows[0]);
  }

  /** Shared by both the "a session already exists for this call" fallback
   * below `createOrReuseVoiceSession` hits on an insert conflict, and the
   * "the ledger already names a session" branch of
   * `admitWithinTransaction` -- a single read of the one row either path
   * needs to validate against the currently-resolved scope, and (for the
   * capability this call must leave admission holding) the row's own
   * currently-pinned `routeProfileVersion`/`leaseEpoch` -- never assumed
   * from this process's current config or a fixed default, since a resent
   * call must keep whatever it was actually pinned to. */
  private async findVoiceSessionByProviderCall(
    tx: VoiceQueryExecutor,
    providerAccountId: string,
    providerCallId: string,
  ): Promise<AdmittedSessionIdentity | null> {
    const result = await tx.query<{
      voice_session_id: string;
      call_id: string;
      resource_scope_id: string;
      line_binding_id: string;
      route_profile_version: number;
      lease_epoch: number;
    }>(
      `
        SELECT voice_session_id, call_id, resource_scope_id, line_binding_id,
               route_profile_version, lease_epoch
        FROM voice.session
        WHERE provider_account_id = $1 AND provider_call_id = $2
      `,
      [providerAccountId, providerCallId],
    );
    const row = result.rows[0];
    return row
      ? {
          sessionId: row.voice_session_id,
          callId: row.call_id,
          resourceScopeId: row.resource_scope_id,
          lineBindingId: row.line_binding_id,
          routeProfileVersion: row.route_profile_version,
          leaseEpoch: row.lease_epoch,
        }
      : null;
  }

  /**
   * Mints the real, durable `voice.session` row for a new call --
   * previously no production write path created one at all (SD §4.1 step
   * 2's own session persistence). `ON CONFLICT (provider_account_id,
   * provider_call_id) DO NOTHING` + fallback read-back is the same
   * idempotency convention `VoiceBookingRepository.insertCallAdmission`
   * already uses for its own ledger; a concurrent retry that loses the
   * insert race still resolves to the SAME session id, never a second row
   * for the same call. The fallback-read case also re-validates the
   * existing row's scope/line binding against what is resolved RIGHT NOW,
   * so a stale session from a superseded trunk/DID mapping is rejected
   * rather than silently reused.
   */
  private async createOrReuseVoiceSession(
    tx: VoiceQueryExecutor,
    callId: string,
    admission: PbxTrustedCallAdmission,
    resolved: ResolvedVoiceLineScope,
    routeProfile: { profileId: string; version: number },
  ): Promise<AdmittedSessionIdentity> {
    const candidateSessionId = randomUUID();
    const inserted = await tx.query<{ voice_session_id: string }>(
      `
        INSERT INTO voice.session (
          voice_session_id, call_id, provider_account_id, provider_call_id,
          resource_scope_id, line_binding_id, route_profile_id, route_profile_version
        ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
        ON CONFLICT (provider_account_id, provider_call_id) DO NOTHING
        RETURNING voice_session_id
      `,
      [
        candidateSessionId,
        callId,
        admission.providerAccountId,
        admission.providerCallId,
        resolved.resourceScope.scopeId,
        resolved.lineBinding.lineBindingId,
        routeProfile.profileId,
        routeProfile.version,
      ],
    );
    const insertedRow = inserted.rows[0];
    if (insertedRow) {
      // A freshly inserted row always starts at the schema's own
      // `lease_epoch` default (0, V0086) -- no second read needed to know
      // it.
      return {
        sessionId: insertedRow.voice_session_id,
        callId,
        resourceScopeId: resolved.resourceScope.scopeId,
        lineBindingId: resolved.lineBinding.lineBindingId,
        routeProfileVersion: routeProfile.version,
        leaseEpoch: 0,
      };
    }

    const existing = await this.findVoiceSessionByProviderCall(
      tx,
      admission.providerAccountId,
      admission.providerCallId,
    );
    if (!existing) {
      throw new Error(
        "voice.session insert conflicted but no existing row could be located",
      );
    }
    if (
      existing.resourceScopeId !== resolved.resourceScope.scopeId ||
      existing.lineBindingId !== resolved.lineBinding.lineBindingId
    ) {
      throw new ApiRequestError(
        409,
        "VOICE_PBX_SESSION_SCOPE_MISMATCH",
        "An existing voice session for this call no longer matches the currently resolved line/tenant scope.",
      );
    }
    return existing;
  }

  /**
   * `voice.session` must exist before this writes `record.voiceSessionId`
   * (the generated `crm.phase1_call_sessions.voice_session_id` column has
   * a hard FK to it) -- callers must call this strictly after
   * `createOrReuseVoiceSession` has returned, never before. The `IS
   * DISTINCT FROM` guard makes a retried admission a no-op write instead
   * of unconditionally touching a row that is already correctly linked.
   */
  private async linkCrmCallToSession(
    tx: VoiceQueryExecutor,
    callId: string,
    sessionId: string,
  ): Promise<void> {
    await tx.query(
      `
        UPDATE crm.phase1_call_sessions
        SET record = record || jsonb_build_object('voiceSessionId', $2::text)
        WHERE call_id = $1
          AND record ->> 'voiceSessionId' IS DISTINCT FROM $2
      `,
      [callId, sessionId],
    );
  }

  /** Removes a CRM call row `ensureCrmCallRow` speculatively created for a
   * `deriveCallId` output that turned out to never be the call_id any real
   * `voice.session` row actually uses (see `createSessionAndAttachLedger`'s
   * `voice.session` insert-race handling) -- it was never linked to any
   * session (`linkCrmCallToSession` only ever runs against the row that
   * DID win), so deleting it can never orphan a real session's own CRM
   * link. */
  private async deleteProvisionalCrmCallRow(
    tx: VoiceQueryExecutor,
    callId: string,
  ): Promise<void> {
    await tx.query(`DELETE FROM crm.phase1_call_sessions WHERE call_id = $1`, [
      callId,
    ]);
  }

  /** Locks (or simply reads, if none exists yet) the admission ledger row
   * for this exact call. `FOR UPDATE` serializes concurrent admitters
   * against each other WHEN a row already exists; Postgres re-fetches the
   * latest committed row once a concurrent admitter's lock is granted, so
   * a racing retry never acts on a stale pre-lock snapshot. It cannot lock
   * a row that does not exist yet -- `createSessionAndAttachLedger` below
   * closes that specific gap itself by validating whichever row actually
   * wins its own ledger insert. */
  private async lockLedgerRow(
    tx: VoiceQueryExecutor,
    admission: PbxTrustedCallAdmission,
  ): Promise<VoiceCallAdmissionLedgerRow | null> {
    const result = await tx.query<VoiceCallAdmissionLedgerRow>(
      `
        SELECT admission_id, provider_account_id, provider_call_id,
               line_binding_id, brand_id, outcome, voice_session_id
        FROM voice.call_admission
        WHERE provider_account_id = $1 AND provider_call_id = $2
        FOR UPDATE
      `,
      [admission.providerAccountId, admission.providerCallId],
    );
    return result.rows[0] ?? null;
  }

  /** - A ledger row recording anything other than `admitted` (e.g. a prior
   *   kill-switch/queue `overflow` or `failed` outcome) fails closed --
   *   that call was never actually admitted, and a retry (or a late
   *   writer that wins a race against this call's own ledger insert) must
   *   never reinterpret the record as authority to mint a token.
   * - A ledger row admitted under a DIFFERENT line binding/brand than
   *   `resolved` names right now (the trunk/DID mapping changed between
   *   the original admission and this retry) fails closed rather than
   *   trusting the old scope. */
  private assertLedgerAdmitted(
    ledgerRow: VoiceCallAdmissionLedgerRow,
    resolved: ResolvedVoiceLineScope,
  ): void {
    if (ledgerRow.outcome !== "admitted") {
      throw new ApiRequestError(
        403,
        "VOICE_PBX_ADMISSION_NOT_ADMITTED",
        `Call admission ledger already recorded outcome '${ledgerRow.outcome}' for this call; refusing to mint call authority.`,
        { outcome: ledgerRow.outcome },
      );
    }
    if (
      ledgerRow.line_binding_id !== resolved.lineBinding.lineBindingId ||
      ledgerRow.brand_id !== resolved.resourceScope.brandId
    ) {
      throw new ApiRequestError(
        403,
        "VOICE_PBX_ADMISSION_SCOPE_MISMATCH",
        "Call admission ledger scope does not match the currently resolved line/tenant scope; refusing to mint call authority.",
      );
    }
  }

  /** A ledger row that already names a `voice.session` is validated
   * against that session's own identity/scope (defense in depth against a
   * corrupted or cross-call ledger link) -- no new writes needed. */
  private async validateLinkedSession(
    tx: VoiceQueryExecutor,
    admission: PbxTrustedCallAdmission,
    resolved: ResolvedVoiceLineScope,
    linkedSessionId: string,
  ): Promise<AdmittedSessionIdentity> {
    const sessionRow = await this.findVoiceSessionByProviderCall(
      tx,
      admission.providerAccountId,
      admission.providerCallId,
    );
    if (
      !sessionRow ||
      sessionRow.sessionId !== linkedSessionId ||
      sessionRow.resourceScopeId !== resolved.resourceScope.scopeId ||
      sessionRow.lineBindingId !== resolved.lineBinding.lineBindingId
    ) {
      throw new ApiRequestError(
        409,
        "VOICE_PBX_SESSION_LEDGER_MISMATCH",
        "Call admission ledger references a session that no longer matches this call's identity/scope.",
      );
    }
    sessionRow.recordingPolicy = await this.readRouteProfileRecordingPolicy(
      tx,
      sessionRow.sessionId,
    );
    return sessionRow;
  }

  /**
   * Creates/reuses the real `voice.session` row for a call with no linked
   * session yet, links the ledger (and the CRM call record) to it, and
   * returns its full identity. `mode: "update"` is for a ledger row that
   * already exists (`admitted`, no session yet) -- a plain `UPDATE`.
   * `mode: "insert"` is for no ledger row at all: it attempts the ledger
   * insert itself, but that insert can lose a race against some OTHER
   * writer (e.g. `VoicePolicyService`'s own kill-switch/queue-admission
   * path, which writes this exact ledger table directly, outside this
   * transaction) that commits a row for this exact call in the window
   * between `lockLedgerRow` finding nothing and this insert running --
   * `FOR UPDATE` cannot lock a row that does not exist yet. `ON CONFLICT
   * ... RETURNING` makes that loss observable (`rows[0]` absent) rather
   * than silently swallowed: on a lost race this re-locks and validates
   * whichever row actually won (the same `assertLedgerAdmitted` check the
   * row-already-existed branch above uses) BEFORE trusting it -- a losing
   * overflow/failed winner throws, rolling back the `voice.session`/CRM
   * rows this same transaction already wrote, so a stale local session
   * can never outlive the ledger decision that actually governs this
   * call.
   *
   * Both `mode`s can reach here for a call whose `voice.session` row
   * ALREADY exists even though the ledger has no link to it yet -- e.g. a
   * ledger row written before this service's own session-persistence path
   * existed, or an earlier request that lost a session-insert race. That
   * existing row's own `call_id`/route profile/lease are read back and
   * reused EXACTLY as they are (never re-derived) before anything else
   * runs: deriving a fresh `call_id` and `ensureCrmCallRow`-ing it first
   * would otherwise link a second, unrelated CRM call row to this session
   * while `voice.session.call_id` itself never moves off its real value.
   */
  private async createSessionAndAttachLedger(
    tx: VoiceQueryExecutor,
    admission: PbxTrustedCallAdmission,
    resolved: ResolvedVoiceLineScope,
    mode: "update" | "insert",
  ): Promise<AdmittedSessionIdentity> {
    const existingSession = await this.findVoiceSessionByProviderCall(
      tx,
      admission.providerAccountId,
      admission.providerCallId,
    );
    let session: AdmittedSessionIdentity;
    if (existingSession) {
      if (
        existingSession.resourceScopeId !== resolved.resourceScope.scopeId ||
        existingSession.lineBindingId !== resolved.lineBinding.lineBindingId
      ) {
        throw new ApiRequestError(
          409,
          "VOICE_PBX_SESSION_SCOPE_MISMATCH",
          "An existing voice session for this call no longer matches the currently resolved line/tenant scope.",
        );
      }
      session = existingSession;
      await this.linkCrmCallToSession(tx, session.callId, session.sessionId);
    } else {
      // Replay of an already-authorized session is handled above. New calls
      // must pass both the process/line policy and shared stop authority before
      // ANY CRM/session/ledger write or credential can be created.
      await this.policy.assertPbxAdmissionAllowed(tx, {
        brandId: resolved.resourceScope.brandId,
        lineId: resolved.lineBinding.lineBindingId,
        dnis: admission.dnis,
      });
      const callId = this.deriveCallId(admission);
      const routeProfile = await this.ensureRouteProfile(tx);
      const createdCrmRow = await this.ensureCrmCallRow(
        tx,
        callId,
        admission.assertedCallerPhone,
      );
      session = await this.createOrReuseVoiceSession(
        tx,
        callId,
        admission,
        resolved,
        routeProfile,
      );
      if (session.callId !== callId && createdCrmRow) {
        // Lost a concurrent `voice.session` insert race against a row
        // whose own `call_id` does not match what `deriveCallId` computes
        // for this tuple right now (e.g. a session created under an
        // earlier call-id derivation scheme). The provisional CRM row
        // `ensureCrmCallRow` just speculatively created for OUR `callId`
        // is now a dangling row nobody will ever reference -- remove it
        // rather than leaving two CRM rows competing over one session.
        // Only when THIS call actually created it, though
        // (`createdCrmRow`) -- if a row at `callId` already existed
        // before this transaction started (for whatever unrelated
        // reason), it is real data this call never owned and must never
        // delete.
        await this.deleteProvisionalCrmCallRow(tx, callId);
      }
      // `session.callId` -- never the locally derived `callId` -- in case
      // `createOrReuseVoiceSession` itself lost that race and fell back
      // to an already-existing row with its own call_id.
      await this.linkCrmCallToSession(tx, session.callId, session.sessionId);
    }

    session.recordingPolicy = await this.readRouteProfileRecordingPolicy(
      tx,
      session.sessionId,
    );

    if (mode === "update") {
      await tx.query(
        `
          UPDATE voice.call_admission SET voice_session_id = $3
          WHERE provider_account_id = $1 AND provider_call_id = $2
        `,
        [
          admission.providerAccountId,
          admission.providerCallId,
          session.sessionId,
        ],
      );
      return session;
    }

    const inserted = await tx.query<{ admission_id: string }>(
      `
        INSERT INTO voice.call_admission (
          admission_id, provider_account_id, provider_call_id, received_at,
          line_binding_id, brand_id, outcome, voice_session_id
        ) VALUES ($1,$2,$3,now(),$4,$5,'admitted',$6)
        ON CONFLICT (provider_account_id, provider_call_id) DO NOTHING
        RETURNING admission_id
      `,
      [
        randomUUID(),
        admission.providerAccountId,
        admission.providerCallId,
        resolved.lineBinding.lineBindingId,
        resolved.resourceScope.brandId,
        session.sessionId,
      ],
    );
    if (inserted.rows[0]) {
      return session;
    }

    // Lost the race: some other writer committed a ledger row for this
    // exact call between this method's own `lockLedgerRow` (which found
    // nothing) and the insert attempt just above. Re-lock and validate
    // whichever row actually won before trusting the session/CRM rows
    // this same transaction already wrote.
    const winningRow = await this.lockLedgerRow(tx, admission);
    if (!winningRow) {
      throw new Error(
        "voice.call_admission insert conflicted but no existing row could be located",
      );
    }
    this.assertLedgerAdmitted(winningRow, resolved);
    if (
      winningRow.voice_session_id &&
      winningRow.voice_session_id !== session.sessionId
    ) {
      throw new ApiRequestError(
        409,
        "VOICE_PBX_SESSION_LEDGER_MISMATCH",
        "Call admission ledger references a session that no longer matches this call's identity/scope.",
      );
    }
    if (!winningRow.voice_session_id) {
      await tx.query(
        `
          UPDATE voice.call_admission SET voice_session_id = $3
          WHERE provider_account_id = $1 AND provider_call_id = $2
        `,
        [
          admission.providerAccountId,
          admission.providerCallId,
          session.sessionId,
        ],
      );
    }
    return session;
  }

  /**
   * The single transaction `admitCall` runs every durable write/validate
   * through: locks the admission ledger row for this exact call (if one
   * exists already), validates it, and either returns the session it
   * already names or creates/attaches one -- see `lockLedgerRow`,
   * `assertLedgerAdmitted`, `validateLinkedSession`, and
   * `createSessionAndAttachLedger` for exactly what each step fails
   * closed on.
   */
  private async admitWithinTransaction(
    tx: VoiceQueryExecutor,
    admission: PbxTrustedCallAdmission,
    resolved: ResolvedVoiceLineScope,
  ): Promise<AdmittedSessionIdentity> {
    const ledgerRow = await this.lockLedgerRow(tx, admission);
    if (!ledgerRow) {
      return this.createSessionAndAttachLedger(
        tx,
        admission,
        resolved,
        "insert",
      );
    }

    this.assertLedgerAdmitted(ledgerRow, resolved);
    if (ledgerRow.voice_session_id) {
      return this.validateLinkedSession(
        tx,
        admission,
        resolved,
        ledgerRow.voice_session_id,
      );
    }
    return this.createSessionAndAttachLedger(tx, admission, resolved, "update");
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

  /**
   * UV-REC-002 / `VOICE_RECORDING_FINALIZE_AUTHORITY`: mints the narrower
   * `finalize`-operation call-authority token `/recording/finalize`
   * requires -- deliberately a SEPARATE token from the `admit`-operation
   * one `admitCall` mints, never a reused/widened admission token (an
   * `admit` token presented here is rejected by `verifyCallAuthorityToken`'s
   * own operation check, same as a `finalize` token presented to
   * `POST /sessions`).
   *
   * Called in-process by `createVoiceMediaRecordingAdapter`'s
   * `VoiceRecordingFinalizeAuthority` (no incoming HTTP request/identity of
   * its own -- this runs from `VoiceCommandRunnerService`'s async
   * `finalize_recording` work-item loop), so it can never re-authenticate a
   * live caller the way `admitCall` does. Instead it re-derives the EXACT
   * `principalId`/`epoch` the real admission bound this session to, from
   * this same service's own durable `voice.recording_continuation_event`
   * journal (`VoiceBookingRepository.readRecordingContinuation`, populated
   * by `MediaWorkerServer`'s `POST /sessions` -> `RecordingContinuation.
   * recordAdmission` relay) -- never a fresh/guessed/caller-declared
   * identity. `MediaWorkerServer.recordingContinuation.readAttachedAdmission`
   * on the worker side re-derives the identical fact from the identical
   * durable event, so the two sides agree without either trusting the other
   * caller's say-so. Requires the session's latest admission to have a
   * matching consumed attachment and a trusted closure for this exact scope.
   */
  async issueRecordingAuthority(
    claims: VoiceCapabilityTokenClaims,
    legId: string,
    mediaEpoch: number,
    consentEventSourceId: string,
  ): Promise<string | undefined> {
    const grant = await this.readScopedRecordingConsent(
      claims,
      legId,
      mediaEpoch,
      consentEventSourceId,
    );
    if (!grant) return undefined;
    return this.signToken({
      principalId: claims.servicePrincipalId,
      sessionId: claims.voiceSessionId,
      epoch: 1,
      operation: "admit",
      ttlSeconds: 30,
      scope: grant.scope,
    });
  }

  async verifyPairedRecordingDisclosure(
    claims: VoiceCapabilityTokenClaims,
    legId: string,
    input: {
      mediaEpoch: number;
      consentSourceEventId: string;
      audioSha256: string;
      disclosureTextVersion: string;
      captureStartedAt: string;
      asteriskId: string;
    },
  ): Promise<boolean> {
    const grant = await this.readScopedRecordingConsent(
      claims,
      legId,
      input.mediaEpoch,
      input.consentSourceEventId,
    );
    return (
      grant?.approvedAsset.pairedDisclosure?.audioSha256 ===
        input.audioSha256 &&
      grant.approvedAsset.disclosureTextVersion ===
        input.disclosureTextVersion &&
      grant.asteriskId === input.asteriskId &&
      Date.parse(input.captureStartedAt) >= grant.consentAt
    );
  }

  private async readScopedRecordingConsent(
    claims: VoiceCapabilityTokenClaims,
    legId: string,
    mediaEpoch: number,
    consentEventSourceId: string,
  ) {
    const isDtmfConsentSource = /^asterisk-dtmf:[a-f0-9]{64}$/.test(
      consentEventSourceId,
    );
    const speechEvidenceRef = consentEventSourceId.startsWith("speech-consent:")
      ? consentEventSourceId.slice("speech-consent:".length)
      : undefined;
    const isSpeechConsentSource =
      speechEvidenceRef !== undefined &&
      consentEventSourceId.length <= 150 &&
      speechEvidenceRef.length > 0 &&
      speechEvidenceRef === speechEvidenceRef.trim();
    if (!isDtmfConsentSource && !isSpeechConsentSource) return undefined;
    return this.repository.withTransaction(async (tx) => {
      const result = await tx.query<PbxConsentGrantRow>(
        `
          SELECT s.call_id, scope.brand_id, s.provider_account_id, s.line_binding_id,
                 leg.leg_id, profile.recording_policy, notice.payload AS notice,
                 consent.payload AS consent, notice.occurred_at AS notice_at,
                 consent.occurred_at AS consent_at, notice.sequence AS notice_sequence
          FROM voice.session AS s
          JOIN voice.resource_scope AS scope ON scope.scope_id = s.resource_scope_id
          JOIN voice.line_binding AS line ON line.line_binding_id = s.line_binding_id
            AND line.brand_id = scope.brand_id AND line.provider_account_id = s.provider_account_id
          JOIN voice.route_profile AS profile ON profile.profile_id = s.route_profile_id
            AND profile.version = s.route_profile_version
          JOIN voice.call_leg AS leg ON leg.voice_session_id = s.voice_session_id
            AND leg.provider_account_id = s.provider_account_id
            AND leg.provider_leg_id = s.provider_call_id
            AND leg.leg_role = 'inbound_carrier' AND leg.ended_at IS NULL
          JOIN voice.session_event AS consent ON consent.voice_session_id = s.voice_session_id
            AND consent.leg_id = leg.leg_id AND consent.media_epoch = leg.media_epoch
            AND consent.lease_epoch = s.lease_epoch AND consent.provider_account_id = s.provider_account_id
            AND consent.source = $8 AND consent.event_type = $9 AND consent.source_event_id = $7
          JOIN voice.session_event AS notice ON notice.voice_session_id = s.voice_session_id
            AND notice.leg_id = leg.leg_id AND notice.media_epoch = leg.media_epoch
            AND notice.lease_epoch = s.lease_epoch AND notice.provider_account_id = s.provider_account_id
            AND notice.source = $8 AND notice.event_type = $10
            AND notice.source_event_id = consent.payload->>'noticeSourceEventId'
          WHERE s.voice_session_id = $1 AND s.lease_epoch = $2 AND s.resource_scope_id = $3
            AND s.route_profile_version = $4 AND leg.leg_id = $5 AND leg.media_epoch = $6
            AND line.enabled AND scope.status = 'active' AND s.control_owner = 'ai'
            AND s.dialog_state <> 'closed' AND s.media_state <> 'ended'
            AND notice.sequence < consent.sequence AND consent.sequence <= s.last_applied_control_sequence
            AND notice.occurred_at >= leg.started_at AND consent.occurred_at > notice.occurred_at
            AND NOT EXISTS (
              SELECT 1 FROM voice.session_event AS prior_answer
              WHERE prior_answer.voice_session_id = s.voice_session_id
                AND prior_answer.leg_id = leg.leg_id
                AND prior_answer.media_epoch = leg.media_epoch
                AND prior_answer.lease_epoch = s.lease_epoch
                AND prior_answer.provider_account_id = s.provider_account_id
                AND prior_answer.source = $8 AND prior_answer.event_type = $9
                AND prior_answer.payload->>'noticeSourceEventId' = notice.source_event_id
                AND prior_answer.sequence > notice.sequence
                AND prior_answer.sequence < consent.sequence
            )
            AND NOT EXISTS (
              SELECT 1 FROM voice.session_event AS newer
              WHERE newer.voice_session_id = s.voice_session_id
                AND newer.media_epoch = leg.media_epoch AND newer.lease_epoch = s.lease_epoch
                AND newer.sequence > notice.sequence
                AND newer.sequence <= s.last_applied_control_sequence
                AND (
                  newer.event_type IN ('clear', 'playback_cleared', 'owner_switch', 'language_switch', 'input_unknown')
                  OR (newer.event_type IN ($9, $10) AND newer.sequence > consent.sequence)
                )
            )
          FOR UPDATE OF s, leg
        `,
        [
          claims.voiceSessionId,
          claims.leaseEpoch,
          claims.resourceScopeId,
          claims.routeProfileVersion,
          legId,
          mediaEpoch,
          consentEventSourceId,
          PBX_RECORDING_EVIDENCE_SOURCE,
          PBX_RECORDING_CONSENT,
          PBX_RECORDING_NOTICE,
        ],
      );
      const row = result.rows[0];
      if (!row?.notice || !row.consent) return undefined;

      const policyScope = {
        brandId: row.brand_id,
        providerAccountId: row.provider_account_id,
        lineBindingId: row.line_binding_id,
      };
      const noticeAt = new Date(row.notice_at).getTime();
      const consentAt = new Date(row.consent_at).getTime();
      if (
        !Number.isFinite(noticeAt) ||
        !Number.isFinite(consentAt) ||
        consentAt <= noticeAt ||
        consentAt - noticeAt > MAX_RECORDING_CONSENT_ANSWER_WINDOW_MS ||
        !resolveRecordingEligibility(
          row.recording_policy,
          policyScope,
          new Date(),
        ).eligible ||
        !resolveRecordingEligibility(
          row.recording_policy,
          policyScope,
          new Date(consentAt),
        ).eligible
      )
        return undefined;

      const { notice, consent } = row;
      const approvedAsset = readRecordingNoticeAsset(row.recording_policy);
      if (
        !approvedAsset ||
        !isNonEmptyString(notice.asteriskId) ||
        notice.audioSha256 !== approvedAsset.audioSha256 ||
        notice.audioFormat !== approvedAsset.format ||
        notice.expectedDigit !== approvedAsset.expectedDigit ||
        notice.outcome !== "completed" ||
        notice.completionSource !== "provider_playback" ||
        !isNonEmptyString(notice.playbackMarkerId) ||
        notice.consentEvidenceRef !== row.recording_policy.consentEvidenceRef ||
        notice.disclosureTextVersion !==
          row.recording_policy.disclosureTextVersion ||
        typeof notice.expectedDigit !== "string" ||
        !/^[0-9#*]$/.test(notice.expectedDigit) ||
        consent.replay !== false
      )
        return undefined;

      if (isDtmfConsentSource) {
        const durationMs = consent.durationMs;
        if (
          consent.method !== undefined ||
          typeof durationMs !== "number" ||
          !Number.isSafeInteger(durationMs) ||
          durationMs < 1 ||
          consentAt - durationMs <= noticeAt ||
          notice.asteriskId !== consent.asteriskId ||
          consent.digit !== notice.expectedDigit ||
          consent.timingSource !== "provider"
        )
          return undefined;
      } else {
        const noticeSequence = Number(row.notice_sequence);
        const inputSequence = consent.inputSequence;
        const startedAfterPlaybackSeq = consent.startedAfterPlaybackSeq;
        if (
          consent.method !== "speech_llm" ||
          consent.timingSource !== "speech_utterance" ||
          consent.consentPurpose !== "recording_disclosure" ||
          consent.granted !== true ||
          consent.sourceUtteranceRef !== speechEvidenceRef ||
          !isNonEmptyString(consent.inputItemId) ||
          consent.inputItemId.trim().length === 0 ||
          consent.callerLegId !== row.leg_id ||
          typeof inputSequence !== "number" ||
          !Number.isSafeInteger(inputSequence) ||
          inputSequence < 0 ||
          !Number.isSafeInteger(noticeSequence) ||
          noticeSequence < 1 ||
          typeof startedAfterPlaybackSeq !== "number" ||
          !Number.isSafeInteger(startedAfterPlaybackSeq) ||
          startedAfterPlaybackSeq < noticeSequence ||
          consent.echoFiltered !== true ||
          (consent.asteriskId !== undefined &&
            consent.asteriskId !== notice.asteriskId) ||
          consent.digit !== undefined ||
          consent.durationMs !== undefined
        )
          return undefined;
      }

      const history = await this.repository.readRecordingContinuation(
        claims.voiceSessionId,
        undefined,
        tx,
      );
      if (
        history.some(
          (event) => event.kind === "closure" || event.kind === "finalized",
        )
      ) {
        return undefined;
      }
      const recordingId = createHash("sha256")
        .update(JSON.stringify([claims.voiceSessionId, row.leg_id]))
        .digest("hex");
      return {
        scope: {
          brandId: row.brand_id,
          callId: row.call_id,
          legId: row.leg_id,
          recordingId,
        },
        approvedAsset,
        consentAt,
        asteriskId: notice.asteriskId,
      };
    });
  }

  async issueFinalizeAuthority(
    voiceSessionId: string,
    scope: VoicePbxRecordingScope,
  ): Promise<{ sessionId: string; callAuthorityToken: string }> {
    const events =
      await this.repository.readRecordingContinuation(voiceSessionId);
    const admission = events
      .filter((event) => event.kind === "admission")
      .sort((a, b) => b.payload.epoch - a.payload.epoch)[0];
    if (
      !admission ||
      !isDeepStrictEqual(admission.scope, scope) ||
      !events.some(
        (event) =>
          event.kind === "attachment" &&
          isDeepStrictEqual(event.scope, scope) &&
          isDeepStrictEqual(event.payload, admission.payload),
      ) ||
      !events.some(
        (event) =>
          event.kind === "closure" && isDeepStrictEqual(event.scope, scope),
      )
    ) {
      throw new ApiRequestError(
        403,
        "VOICE_PBX_RECORDING_ADMISSION_UNAVAILABLE",
        "The current recording attachment and call closure are required for finalize authority.",
      );
    }
    const ttlSeconds = Number(
      process.env.VOICE_PBX_CALL_AUTHORITY_TTL_SECONDS ??
        DEFAULT_TOKEN_TTL_SECONDS,
    );
    const token = this.signToken({
      principalId: admission.payload.principalId,
      sessionId: voiceSessionId,
      epoch: admission.payload.epoch,
      operation: "finalize",
      ttlSeconds,
      scope,
    });
    return { sessionId: voiceSessionId, callAuthorityToken: token };
  }
}
