import { randomUUID } from "node:crypto";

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
import {
  VoiceBookingRepository,
  type VoiceQueryExecutor,
} from "./voice-booking.repository";
import {
  VoiceLineScopeService,
  type ResolvedVoiceLineScope,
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

/**
 * The server-side-configured "approved published route profile" admitCall
 * pins every new session to (SD §9.1/§15.2 item 5: route profile version is
 * immutable once pinned to a session). Deliberately never derived from
 * `VoiceLineBindingRecord.operatingProfileId` -- that is an opaque
 * carrier/ops label on the trunk/DID binding, not a `voice.route_profile`
 * primary key, and `VoicePolicyService`'s own publication map is process-
 * local (in-memory only), so it cannot by itself satisfy
 * `voice.session`'s durable FK to `voice.route_profile (profile_id,
 * version)`. Overridable via env for an operator to point at a different
 * approved version without a code change; `ensureRouteProfile` below makes
 * the exact (id, version) pair durable before any session can reference it.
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

type VoiceSessionIdentityRow = {
  voice_session_id: string;
  resource_scope_id: string;
  line_binding_id: string;
};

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

    const sessionId = await this.repository.withTransaction((tx) =>
      this.admitWithinTransaction(tx, admission, resolved),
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

  private getRouteProfileId(): string {
    return (
      process.env.VOICE_PBX_ROUTE_PROFILE_ID?.trim() ||
      DEFAULT_ROUTE_PROFILE_ID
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
   * unique index on `(providerAccountId, providerCallId)` -- prefixing
   * with the provider account keeps two different carriers that happen to
   * reuse the same raw channel id from colliding on one CRM call row. */
  private deriveCallId(admission: PbxTrustedCallAdmission): string {
    return `${admission.providerAccountId}:${admission.providerCallId}`.slice(
      0,
      100,
    );
  }

  /**
   * Makes the exact (profileId, version) pair `getRouteProfileId`/
   * `getRouteProfileVersion` name durable in `voice.route_profile` before
   * any `voice.session` row can reference it -- that table is append-only
   * (immutable once published, SD §9.1), so this is a pure
   * insert-if-missing: once a version exists it is never rewritten, only
   * ever read back by a later call that names the same pair.
   */
  private async ensureRouteProfile(
    tx: VoiceQueryExecutor,
  ): Promise<{ profileId: string; version: number }> {
    const profileId = this.getRouteProfileId();
    const version = this.getRouteProfileVersion();
    await tx.query(
      `
        INSERT INTO voice.route_profile (profile_id, version, models, languages)
        VALUES ($1, $2, '{}'::jsonb, '["zh-TW"]'::jsonb)
        ON CONFLICT (profile_id, version) DO NOTHING
      `,
      [profileId, version],
    );
    return { profileId, version };
  }

  /**
   * `voice.session.call_id` has a hard FK to `crm.phase1_call_sessions
   * (call_id)`, so that row must exist before the `voice.session` insert
   * below -- deliberately WITHOUT `record.voiceSessionId` populated yet
   * (that FK-closing link is written by `linkCrmCallToSession` only after
   * the `voice.session` row this call_id will point to actually exists;
   * see `V0088__voice_runtime_identity_linkage.sql`'s
   * `fk_phase1_call_sessions_voice_session`). `callerPhone` is the
   * established "genuinely not yet known" sentinel (same literal
   * `CallcenterService.linkOrderToCallSession` defaults to) -- there is no
   * caller-asserted ANI anywhere in `PbxTrustedCallAdmission` for this to
   * read instead. `ON CONFLICT DO NOTHING` makes a retried admission for
   * the same call a safe no-op; this never overwrites an already-linked
   * row (e.g. one a human-agent takeover has since enriched).
   */
  private async ensureCrmCallRow(
    tx: VoiceQueryExecutor,
    callId: string,
  ): Promise<void> {
    const now = new Date().toISOString();
    await tx.query(
      `
        INSERT INTO crm.phase1_call_sessions (call_id, status, started_at, updated_at, record)
        VALUES ($1, 'active', now(), now(), $2::jsonb)
        ON CONFLICT (call_id) DO NOTHING
      `,
      [
        callId,
        JSON.stringify({
          callId,
          callType: "booking",
          callerPhone: "unknown",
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
  }

  /** Shared by both the "a session already exists for this call" fallback
   * below `createOrReuseVoiceSession` hits on an insert conflict, and the
   * "the ledger already names a session" branch of
   * `admitWithinTransaction` -- a single read of the one row either path
   * needs to validate against the currently-resolved scope. */
  private async findVoiceSessionByProviderCall(
    tx: VoiceQueryExecutor,
    providerAccountId: string,
    providerCallId: string,
  ): Promise<{
    voiceSessionId: string;
    resourceScopeId: string;
    lineBindingId: string;
  } | null> {
    const result = await tx.query<VoiceSessionIdentityRow>(
      `
        SELECT voice_session_id, resource_scope_id, line_binding_id
        FROM voice.session
        WHERE provider_account_id = $1 AND provider_call_id = $2
      `,
      [providerAccountId, providerCallId],
    );
    const row = result.rows[0];
    return row
      ? {
          voiceSessionId: row.voice_session_id,
          resourceScopeId: row.resource_scope_id,
          lineBindingId: row.line_binding_id,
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
  ): Promise<string> {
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
      return insertedRow.voice_session_id;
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
    return existing.voiceSessionId;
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

  /**
   * The single transaction `admitCall` runs every durable write/validate
   * through. Reads the admission ledger row for this exact call `FOR
   * UPDATE` first (locks it for the rest of this transaction when it
   * already exists; Postgres re-fetches the latest committed row once a
   * concurrent admitter's lock is granted, so a racing retry never acts on
   * a stale pre-lock snapshot):
   *
   * - A ledger row recording anything other than `admitted` (e.g. a prior
   *   kill-switch/queue `overflow` or `failed` outcome) fails closed --
   *   that call was never actually admitted, and a retry must never
   *   reinterpret the stale record as authority to mint a token.
   * - A ledger row admitted under a DIFFERENT line binding/brand than
   *   `resolved` names right now (the trunk/DID mapping changed between
   *   the original admission and this retry) fails closed rather than
   *   trusting the old scope.
   * - A ledger row that already names a `voice.session` is validated
   *   against that session's own identity/scope (defense in depth against
   *   a corrupted or cross-call ledger link) and, if it checks out, its
   *   session id is returned directly -- no new writes needed.
   * - Otherwise (no ledger row yet, or an `admitted` row that predates
   *   this session-persistence path and has no linked session) this
   *   creates/reuses the real `voice.session` row and links the ledger
   *   (and the CRM call record) to it before returning.
   */
  private async admitWithinTransaction(
    tx: VoiceQueryExecutor,
    admission: PbxTrustedCallAdmission,
    resolved: ResolvedVoiceLineScope,
  ): Promise<string> {
    const existingLedger = await tx.query<VoiceCallAdmissionLedgerRow>(
      `
        SELECT admission_id, provider_account_id, provider_call_id,
               line_binding_id, brand_id, outcome, voice_session_id
        FROM voice.call_admission
        WHERE provider_account_id = $1 AND provider_call_id = $2
        FOR UPDATE
      `,
      [admission.providerAccountId, admission.providerCallId],
    );
    const ledgerRow = existingLedger.rows[0];

    if (ledgerRow) {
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
      if (ledgerRow.voice_session_id) {
        const sessionRow = await this.findVoiceSessionByProviderCall(
          tx,
          admission.providerAccountId,
          admission.providerCallId,
        );
        if (
          !sessionRow ||
          sessionRow.voiceSessionId !== ledgerRow.voice_session_id ||
          sessionRow.resourceScopeId !== resolved.resourceScope.scopeId ||
          sessionRow.lineBindingId !== resolved.lineBinding.lineBindingId
        ) {
          throw new ApiRequestError(
            409,
            "VOICE_PBX_SESSION_LEDGER_MISMATCH",
            "Call admission ledger references a session that no longer matches this call's identity/scope.",
          );
        }
        return ledgerRow.voice_session_id;
      }
    }

    const callId = this.deriveCallId(admission);
    const routeProfile = await this.ensureRouteProfile(tx);
    await this.ensureCrmCallRow(tx, callId);
    const sessionId = await this.createOrReuseVoiceSession(
      tx,
      callId,
      admission,
      resolved,
      routeProfile,
    );
    await this.linkCrmCallToSession(tx, callId, sessionId);

    if (ledgerRow) {
      await tx.query(
        `
          UPDATE voice.call_admission SET voice_session_id = $3
          WHERE provider_account_id = $1 AND provider_call_id = $2
        `,
        [admission.providerAccountId, admission.providerCallId, sessionId],
      );
    } else {
      await tx.query(
        `
          INSERT INTO voice.call_admission (
            admission_id, provider_account_id, provider_call_id, received_at,
            line_binding_id, brand_id, outcome, voice_session_id
          ) VALUES ($1,$2,$3,now(),$4,$5,'admitted',$6)
          ON CONFLICT (provider_account_id, provider_call_id) DO NOTHING
        `,
        [
          randomUUID(),
          admission.providerAccountId,
          admission.providerCallId,
          resolved.lineBinding.lineBindingId,
          resolved.resourceScope.brandId,
          sessionId,
        ],
      );
    }

    return sessionId;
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
