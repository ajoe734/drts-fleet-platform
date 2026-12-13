/**
 * Pure, socket-free helpers for the Fleet human-role hosted job. Kept apart
 * from fleet-human-roles.ts so they can be unit tested without a network.
 */
import { fileURLToPath } from "node:url";

/**
 * Resolves a file next to the calling module. `tsx` launches this job's
 * entrypoint in CommonJS mode, where `import.meta.dirname` is undefined;
 * `import.meta.url` stays populated in that same mode, so anchor on it
 * instead (same pattern as sr-live-mail-001/mailbox-observer.ts).
 */
export function resolveSiblingScriptPath(moduleUrl: string, fileName: string): string {
  return fileURLToPath(new URL(fileName, moduleUrl));
}

export function syntheticRunId(candidateSha: string): string {
  const shortSha = candidateSha.slice(0, 12);
  const nonce = Math.random().toString(36).slice(2, 10);
  return `fhrh-${shortSha}-${nonce}`;
}

export function syntheticEntrySlug(runId: string, label: string): string {
  return `${runId}-${label}`;
}

/**
 * Meets PasswordPolicyService's single-factor minimum (SA/SD PWD-LOGIN-008):
 * long, mixed-case, digits and a symbol. Never logged or persisted by the
 * caller; only ever sent over HTTPS to accept-with-password/password-login.
 */
export function syntheticStaffPassword(): string {
  const alphabetUpper = "ABCDEFGHJKLMNPQRSTUVWXYZ";
  const alphabetLower = "abcdefghijkmnpqrstuvwxyz";
  const digits = "23456789";
  const symbols = "!@#$%^&*-_=+";
  const pick = (alphabet: string, count: number) =>
    Array.from(
      { length: count },
      () => alphabet[Math.floor(Math.random() * alphabet.length)],
    ).join("");
  const raw =
    pick(alphabetUpper, 6) + pick(alphabetLower, 8) + pick(digits, 4) + pick(symbols, 2);
  return raw
    .split("")
    .sort(() => Math.random() - 0.5)
    .join("");
}

export function maskLines(secrets: readonly string[]): string[] {
  return [...new Set(secrets.filter((value) => value && value.trim()))].map(
    (value) => `::add-mask::${value.replace(/%/g, "%25")}`,
  );
}

/** Scans a JSON-serializable evidence object for leaked mail/credential shapes. */
export function assertNoLeakedSecretsInEvidence(
  evidence: unknown,
  forbidden: readonly string[],
): void {
  const serialized = JSON.stringify(evidence);
  for (const secret of forbidden) {
    if (secret && secret.trim() && serialized.includes(secret)) {
      throw new Error("Evidence file would leak a masked secret value");
    }
  }
  if (/@/.test(serialized.replace(/"@type"|"@context"/g, ""))) {
    throw new Error("Evidence file carries an '@' character; emails are not allowed");
  }
  if (/eyJ[A-Za-z0-9_-]{10,}/.test(serialized)) {
    throw new Error("Evidence file carries a JWT-shaped token");
  }
}

/**
 * Every real API response crosses the global SnakeCaseInterceptor
 * (apps/api/src/common/snake-case.interceptor.ts, registered as an
 * APP_INTERCEPTOR, so it applies to every route and every error envelope
 * via SnakeCaseExceptionFilter): `actorType` becomes `actor_type`,
 * `fleetPartnerId` becomes `fleet_partner_id`, and so on, recursively.
 * Every parser in this module reads camelCase, so this must run on every
 * response body before any field access -- same idiom as
 * tests/e2e/system-remediation/sr-live-map-001/wire-response.ts's
 * normalizeApiResponse. The regex only matches an underscore followed by
 * a lowercase letter, so an already-camelCase body (or a plain string
 * value) passes through unchanged -- safe to apply unconditionally.
 */
export function normalizeApiResponse(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(normalizeApiResponse);
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([key, item]) => [
        key.replace(/_([a-z])/g, (_match, letter: string) => letter.toUpperCase()),
        normalizeApiResponse(item),
      ]),
    );
  }
  return value;
}

export interface DriverFleetAffiliationRef {
  driverId: string;
  fleetPartnerId: string;
  effectiveFrom: string;
  effectiveUntil: string | null;
}

/** Mirrors supply-readiness.service.ts's own isAffiliationActive check for
 * the driver shape (DriverFleetAffiliationRecord has no `status` field,
 * only effectiveFrom/effectiveUntil): the admin driver-affiliation list
 * can include rows whose window has not started yet or has already
 * ended, so matching only on ids would accept a real but currently
 * inactive affiliation as "owned," when the real readiness scoping would
 * not. */
export function isDriverAffiliationCurrentlyActive(
  affiliation: DriverFleetAffiliationRef,
  now: string,
): boolean {
  if (affiliation.effectiveFrom > now) return false;
  if (affiliation.effectiveUntil !== null && affiliation.effectiveUntil < now) return false;
  return true;
}

export interface InviteIssuedShape {
  invitationId: string;
  membershipId: string;
  principalId: string;
  roleCode: string;
  expiresAt: string;
  deliveryOutcome: "sent" | "unavailable" | "failed";
}

export interface InviteIssuedIds {
  invitationId: string;
  membershipId: string;
}

/** Lenient extraction of just the ids a 201 response already proves were
 * created, usable even when the full envelope (parseInviteIssuedResponse)
 * would reject the same response for a missing/invalid field elsewhere
 * (e.g. expiresAt): the server already created a real invitation and
 * membership once 201 is returned, so cleanup must be registrable from
 * these ids before the stricter shape check runs, not only after it
 * succeeds -- otherwise a shape defect in an unrelated field would leak
 * the real invitation/membership this run caused to exist. */
export function parseInviteIssuedIds(body: unknown): InviteIssuedIds | null {
  const data = (body as { data?: Record<string, unknown> } | null)?.data;
  const invitation = data?.invitation as Record<string, unknown> | undefined;
  const member = data?.member as Record<string, unknown> | undefined;
  if (
    typeof invitation?.invitationId !== "string" ||
    !invitation.invitationId ||
    typeof member?.membershipId !== "string" ||
    !member.membershipId
  )
    return null;
  return { invitationId: invitation.invitationId, membershipId: member.membershipId };
}

/** Validates the real inviteFleetStaff envelope shape against its contract.
 * `expiresAt` is required: the mailbox observer binds the mail it selects
 * to this exact value (see requireMatchingInvitationExpiry), so a stale
 * mail left over from an earlier aborted run -- which carries a different,
 * already-past expiresAt -- is rejected instead of silently accepted. */
export function parseInviteIssuedResponse(body: unknown): InviteIssuedShape {
  const data = (body as { data?: Record<string, unknown> } | null)?.data;
  const invitation = data?.invitation as Record<string, unknown> | undefined;
  const member = data?.member as Record<string, unknown> | undefined;
  if (
    !data ||
    !invitation ||
    typeof invitation.invitationId !== "string" ||
    !invitation.invitationId ||
    typeof invitation.roleCode !== "string" ||
    typeof invitation.expiresAt !== "string" ||
    !invitation.expiresAt ||
    !member ||
    typeof member.membershipId !== "string" ||
    !member.membershipId ||
    typeof member.principalId !== "string" ||
    !member.principalId ||
    typeof data.deliveryOutcome !== "string" ||
    !["sent", "unavailable", "failed"].includes(data.deliveryOutcome)
  ) {
    throw new Error("Invitation issuance response does not match the contract shape");
  }
  return {
    invitationId: invitation.invitationId,
    membershipId: member.membershipId,
    principalId: member.principalId,
    roleCode: invitation.roleCode,
    expiresAt: invitation.expiresAt,
    deliveryOutcome: data.deliveryOutcome as InviteIssuedShape["deliveryOutcome"],
  };
}

export type SecondFleetFixtureResolution =
  | { ok: true; fleetPartnerId: string; readinessDriverId: string }
  | { ok: false; missing: string[] };

/** This run creates no second Fleet partner and no fourth persona (that
 * would be a new account, which this task's own prompt forbids); a real
 * cross-fleet negative control instead needs an already-existing,
 * already-approved second Fleet partner id and one of its real readiness
 * subjects (a driver id) supplied from outside this run. Pure so the
 * caller can run this deterministic check -- and fail closed on it --
 * before resolving the invite mailbox or minting an admin session, let
 * alone writing anything. Returns which named input is missing rather
 * than throwing, so the caller can report it concretely. */
export function resolveSecondFleetFixtureRefs(
  fleetPartnerId: string | undefined,
  readinessDriverId: string | undefined,
): SecondFleetFixtureResolution {
  const normalizedFleetPartnerId = fleetPartnerId?.trim();
  const normalizedDriverId = readinessDriverId?.trim();
  const missing: string[] = [];
  if (!normalizedFleetPartnerId) missing.push("FLEET_HUMAN_ROLE_SECOND_FLEET_PARTNER_ID");
  if (!normalizedDriverId) missing.push("FLEET_HUMAN_ROLE_SECOND_FLEET_READINESS_DRIVER_ID");
  if (missing.length > 0) return { ok: false, missing };
  return { ok: true, fleetPartnerId: normalizedFleetPartnerId!, readinessDriverId: normalizedDriverId! };
}

/** Binds a polled mailbox observation to the specific invitation that was
 * just issued, by its server-assigned expiresAt, instead of trusting IMAP
 * UID order alone: a stale, already-expired invitation mail left over from
 * an earlier aborted run would carry a different expiresAt and must never
 * be accepted in this run's place. */
export function requireMatchingInvitationExpiry(
  observedExpiresAt: string,
  expectedExpiresAt: string,
): void {
  if (observedExpiresAt !== expectedExpiresAt) {
    throw new Error(
      "Mailbox observation's invitation does not match this run's own issued invitation (expiresAt mismatch) -- refusing a possibly stale mail",
    );
  }
}

export interface SessionIdentityShape {
  principalId: string;
  realm: string;
  actorType: string;
  partnerId?: string;
  partnerEntrySlug?: string;
  sessionId?: string;
}

export function parseSessionResponse(body: unknown): SessionIdentityShape {
  const data = (body as { data?: Record<string, unknown> } | null)?.data;
  const identity = data?.identity as Record<string, unknown> | undefined;
  if (
    data?.active !== true ||
    !identity ||
    typeof identity.principalId !== "string" ||
    !identity.principalId ||
    typeof identity.realm !== "string" ||
    typeof identity.actorType !== "string"
  ) {
    throw new Error("Session response does not match the contract shape");
  }
  return {
    principalId: identity.principalId,
    realm: identity.realm,
    actorType: identity.actorType,
    ...(typeof identity.partnerId === "string"
      ? { partnerId: identity.partnerId }
      : {}),
    ...(typeof identity.partnerEntrySlug === "string"
      ? { partnerEntrySlug: identity.partnerEntrySlug }
      : {}),
    ...(typeof identity.sessionId === "string" && identity.sessionId
      ? { sessionId: identity.sessionId }
      : {}),
  };
}

export interface AdminTokenAck {
  token: string;
  sessionId?: string;
  principalId?: string;
}

/**
 * The Admin BFF's `/control-plane-proxy/auth/token` ack keeps its
 * established top-level shape `{token, sessionId, principalId}` -- no
 * `data` envelope and no `realm`/`actorType` (see
 * tests/e2e/operational-document-upload.ts's adminMutation/request helper
 * and owned-referral-business-journey/owned-business.spec.ts around its
 * `control-plane-proxy/auth/token` call, both green on shared dev).
 * Tolerate a `data` envelope too, in case that ever changes, but never
 * require one; authority itself is proved separately, by a session
 * readback (parseSessionResponse), not by trusting any field on this ack.
 */
export function parseAdminTokenAck(body: unknown): AdminTokenAck {
  const envelope = body as { data?: unknown } | null;
  const ack = (
    envelope && typeof envelope === "object" && "data" in envelope && envelope.data
      ? envelope.data
      : envelope
  ) as { token?: unknown; sessionId?: unknown; principalId?: unknown } | null;
  if (!ack || typeof ack.token !== "string" || !ack.token) {
    throw new Error("Admin token exchange did not return a token");
  }
  return {
    token: ack.token,
    ...(typeof ack.sessionId === "string" && ack.sessionId
      ? { sessionId: ack.sessionId }
      : {}),
    ...(typeof ack.principalId === "string" && ack.principalId
      ? { principalId: ack.principalId }
      : {}),
  };
}

export function requireCandidateShaHeader(
  headerValue: string | null,
  expected: string,
): void {
  if (headerValue !== expected) {
    throw new Error(
      "Deployed candidate SHA changed mid-run; aborting rather than trusting stale evidence",
    );
  }
}

/**
 * Live 1b9f3364 / HEAD product denial contracts for a deactivated Fleet staff
 * membership (verified against apps/api/src/common/auth/jwt-auth.service.ts
 * `verifyAccessToken`, apps/api/src/common/auth/bootstrap-auth.guard.ts
 * `activateNonIap`, apps/api/src/modules/auth/auth.controller.ts
 * `denyPasswordLogin`, and apps/api/src/common/snake-case.exception-filter.ts):
 * - Revoked managed JWT presented to `GET /api/auth/session` returns
 *   HTTP 401 with `error.code === "JWT_INVALID"`.
 * - Known valid password for a disabled membership presented to
 *   `POST /api/auth/partner/password-login` returns HTTP 401 with
 *   `error.code === "AUTHENTICATION_FAILED"`.
 */
export const REVOKED_SESSION_EXPECTED_STATUS = 401;
export const REVOKED_SESSION_EXPECTED_CODE = "JWT_INVALID";
export const DISABLED_PASSWORD_LOGIN_EXPECTED_STATUS = 401;
export const DISABLED_PASSWORD_LOGIN_EXPECTED_CODE = "AUTHENTICATION_FAILED";

const SAFE_DIAGNOSTIC_ERROR_CODE_RE = /^[A-Za-z0-9_:-]{1,64}$/;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * Extracts a safe-to-log/persist diagnostic error code from a normalized
 * error envelope. Never echoes raw response bodies, messages, emails, or
 * JWT-like substrings.
 */
export function formatSafeErrorCode(body: unknown): string {
  if (!isPlainObject(body) || !isPlainObject(body.error)) {
    return "<missing-error-envelope>";
  }
  const code = body.error.code;
  if (typeof code !== "string" || !code.trim()) {
    return "<missing-error-code>";
  }
  const trimmed = code.trim();
  if (
    !SAFE_DIAGNOSTIC_ERROR_CODE_RE.test(trimmed) ||
    trimmed.includes("@") ||
    trimmed.includes("eyJ")
  ) {
    return "<redacted-error-code>";
  }
  return trimmed;
}

function assertExactDenialContract(
  contextLabel: string,
  status: number,
  body: unknown,
  expectedStatus: number,
  expectedCode: string,
): void {
  const safeCode = formatSafeErrorCode(body);
  if (status !== expectedStatus) {
    throw new Error(
      `${contextLabel} must return HTTP ${expectedStatus} ${expectedCode}; got HTTP ${status} code=${safeCode}`,
    );
  }
  if (!isPlainObject(body) || !isPlainObject(body.error)) {
    throw new Error(
      `${contextLabel} must return HTTP ${expectedStatus} ${expectedCode}; got HTTP ${status} reason=missing_error_envelope`,
    );
  }
  if (body.data !== undefined) {
    throw new Error(
      `${contextLabel} must return HTTP ${expectedStatus} ${expectedCode}; got HTTP ${status} reason=unexpected_data_envelope code=${safeCode}`,
    );
  }
  if (body.error.code !== expectedCode) {
    throw new Error(
      `${contextLabel} must return HTTP ${expectedStatus} ${expectedCode}; got HTTP ${status} code=${safeCode}`,
    );
  }
  if (body.error.retryable !== false) {
    const reason =
      body.error.retryable === true ? "retryable_error" : "missing_or_invalid_retryable";
    throw new Error(
      `${contextLabel} must return HTTP ${expectedStatus} ${expectedCode} with retryable=false; got HTTP ${status} code=${safeCode} reason=${reason}`,
    );
  }
  if (typeof body.error.message !== "string" || !body.error.message.trim()) {
    throw new Error(
      `${contextLabel} must return HTTP ${expectedStatus} ${expectedCode} with valid error envelope; got HTTP ${status} code=${safeCode} reason=invalid_error_message`,
    );
  }
  if (typeof body.error.traceId !== "string" || !body.error.traceId.trim()) {
    throw new Error(
      `${contextLabel} must return HTTP ${expectedStatus} ${expectedCode} with valid error envelope; got HTTP ${status} code=${safeCode} reason=missing_trace_id`,
    );
  }
}

/**
 * Verifies that a revoked/deactivated Fleet staff session presented to
 * `GET /api/auth/session` is rejected with the exact product contract
 * (`401 JWT_INVALID`), rejecting 429, 5xx, 403, wrong 401 codes, and
 * malformed/missing error envelopes.
 */
export function assertRevokedSessionResponse(
  status: number,
  body: unknown,
): void {
  assertExactDenialContract(
    "Revoked session check",
    status,
    body,
    REVOKED_SESSION_EXPECTED_STATUS,
    REVOKED_SESSION_EXPECTED_CODE,
  );
}

/**
 * Verifies that password login for a disabled Fleet staff membership on
 * `POST /api/auth/partner/password-login` is rejected with the exact product
 * contract (`401 AUTHENTICATION_FAILED`), rejecting 429, 5xx, 403, wrong 401
 * codes, and malformed/missing error envelopes.
 */
export function assertDisabledPasswordLoginResponse(
  status: number,
  body: unknown,
): void {
  assertExactDenialContract(
    "Disabled-account password-login check",
    status,
    body,
    DISABLED_PASSWORD_LOGIN_EXPECTED_STATUS,
    DISABLED_PASSWORD_LOGIN_EXPECTED_CODE,
  );
}

/**
 * NestJS bare `@Post(...)` handlers without `@HttpCode(...)` default to HTTP
 * 201 Created (`RouterResponseController.getStatusByMethod`), while proxies or
 * explicitly annotated POST endpoints may return HTTP 200 OK. Accept either
 * 200 or 201 for POST mutation/action routes (such as invitation revoke,
 * member deactivate, partner-entry deactivate/revoke, and auth POSTs) and
 * reject every other status.
 */
export function isAcceptedPostMutationStatus(status: number): boolean {
  return status === 200 || status === 201;
}

/**
 * Verifies the real `POST .../invitations/:id/revoke` response envelope
 * (`FleetStaffInvitationView` after `normalizeApiResponse`), accepting both
 * HTTP 200 and NestJS bare `@Post` 201 and confirming `revokedAt` is set.
 * Error messages omit raw response bodies so no email/token can leak.
 */
export function assertRevokedInvitationResponse(
  status: number,
  body: unknown,
  expectedInvitationId: string,
): void {
  if (!isAcceptedPostMutationStatus(status)) {
    throw new Error(`Revoking the invitation returned HTTP ${status}`);
  }
  const data = (
    body as { data?: { invitationId?: unknown; revokedAt?: unknown } } | null
  )?.data;
  if (
    !data ||
    data.invitationId !== expectedInvitationId ||
    typeof data.revokedAt !== "string" ||
    !data.revokedAt.trim()
  ) {
    throw new Error(
      `Revoking invitation ${expectedInvitationId} did not return a revoked timestamp (HTTP ${status})`,
    );
  }
}

/**
 * Verifies the real `POST .../members/:id/deactivate` response envelope
 * (`FleetStaffMemberView` after `normalizeApiResponse`), accepting both HTTP
 * 200 and NestJS bare `@Post` 201 and confirming `status === "disabled"` for
 * the exact target `membershipId`. Never echoes raw body or email fields.
 */
export function assertDeactivatedMemberResponse(
  status: number,
  body: unknown,
  expectedMembershipId: string,
): void {
  if (!isAcceptedPostMutationStatus(status)) {
    throw new Error(`Deactivating the membership returned HTTP ${status}`);
  }
  const data = (
    body as { data?: { membershipId?: unknown; status?: unknown } } | null
  )?.data;
  if (
    !data ||
    data.membershipId !== expectedMembershipId ||
    data.status !== "disabled"
  ) {
    throw new Error(
      `Deactivating membership ${expectedMembershipId} did not return status=disabled (HTTP ${status})`,
    );
  }
}

/**
 * Verifies from `GET /api/admin/fleet-partners/:id/invitations?entrySlug=...`
 * that this run's specific `invitationId` is no longer pending (either
 * `revokedAt` or `acceptedAt` is a non-empty timestamp string).
 */
export function assertInvitationNotPendingInList(
  status: number,
  body: unknown,
  invitationId: string,
): void {
  if (status !== 200) {
    throw new Error(
      `Invitation cleanup readback returned HTTP ${status} for ${invitationId}`,
    );
  }
  const items = (
    body as {
      data?: {
        items?: Array<{
          invitationId?: unknown;
          acceptedAt?: unknown;
          revokedAt?: unknown;
        }>;
      };
    } | null
  )?.data?.items;
  const found = Array.isArray(items)
    ? items.find((item) => item.invitationId === invitationId)
    : undefined;
  const hasRevokedAt =
    typeof found?.revokedAt === "string" && found.revokedAt.trim().length > 0;
  const hasAcceptedAt =
    typeof found?.acceptedAt === "string" && found.acceptedAt.trim().length > 0;
  if (!found || (!hasRevokedAt && !hasAcceptedAt)) {
    throw new Error(
      `Invitation ${invitationId} cleanup readback failed: invitation is still pending or missing`,
    );
  }
}

/**
 * Verifies from `GET /api/admin/fleet-partners/:id/human-roles?entrySlug=...`
 * that this run's specific `membershipId` reads back as `status === "disabled"`.
 */
export function assertMembershipDisabledInHumanRoles(
  status: number,
  body: unknown,
  membershipId: string,
): void {
  if (status !== 200) {
    throw new Error(
      `Membership cleanup readback returned HTTP ${status} for ${membershipId}`,
    );
  }
  const items = (
    body as {
      data?: {
        items?: Array<{
          membershipId?: unknown;
          status?: unknown;
        }>;
      };
    } | null
  )?.data?.items;
  const found = Array.isArray(items)
    ? items.find((item) => item.membershipId === membershipId)
    : undefined;
  if (!found || found.status !== "disabled") {
    throw new Error(
      `Membership ${membershipId} cleanup readback failed: expected status=disabled`,
    );
  }
}

export interface ScopedStaffCleanupOps {
  deactivateMember: (membershipId: string) => Promise<void>;
  verifyInvitationNotPending: (invitationId: string) => Promise<void>;
  verifyMembershipDisabled: (membershipId: string) => Promise<void>;
  verifySessionRejected: (token: string) => Promise<void>;
}

export interface ScopedStaffCleanupHandle {
  readonly invitationId: string;
  readonly membershipId: string;
  setIssuedToken(token: string): void;
  getIssuedToken(): string | undefined;
  toCleanupTask(label: string, ops: ScopedStaffCleanupOps): CleanupTask;
}

/**
 * Tracks one invited Fleet staff lifecycle from the moment `inviteFleetStaff`
 * returns HTTP 201 (`invitationId` + `membershipId`), and optionally records
 * the `issuedToken` as soon as `passwordLogin` returns one. Its single LIFO
 * cleanup task runs in strict order:
 *   1. `deactivateMember(membershipId)` (disables membership, revokes pending
 *      invitation and any active sessions server-side),
 *   2. `verifyInvitationNotPending(invitationId)` (instance readback),
 *   3. `verifyMembershipDisabled(membershipId)` (instance readback),
 *   4. `verifySessionRejected(issuedToken)` when a session token was issued.
 *
 * This guarantees bounded cleanup + readback for all three mid-run abort
 * windows: right after invite, after accept before login, and after login.
 */
export function createScopedStaffCleanupHandle(
  ids: InviteIssuedIds,
): ScopedStaffCleanupHandle {
  let issuedToken: string | undefined;
  return {
    invitationId: ids.invitationId,
    membershipId: ids.membershipId,
    setIssuedToken(token: string): void {
      if (token && token.trim()) {
        issuedToken = token;
      }
    },
    getIssuedToken(): string | undefined {
      return issuedToken;
    },
    toCleanupTask(label: string, ops: ScopedStaffCleanupOps): CleanupTask {
      return {
        label,
        run: async () => {
          await ops.deactivateMember(ids.membershipId);
          await ops.verifyInvitationNotPending(ids.invitationId);
          await ops.verifyMembershipDisabled(ids.membershipId);
          if (issuedToken) {
            await ops.verifySessionRejected(issuedToken);
          }
        },
      };
    },
  };
}

export interface CleanupTask {
  label: string;
  run: () => Promise<void>;
}

export interface CleanupOutcome {
  label: string;
  outcome: "cleaned" | "failed";
  error?: string;
}

/**
 * Runs every registered cleanup task in reverse-of-registration (LIFO)
 * order, so an object created later in the run (e.g. a membership) is
 * cleaned before the object it depends on (e.g. its entry or Fleet
 * partner). Each task's own failure is caught and recorded instead of
 * aborting the remaining cleanup, so one broken task cannot strand this
 * run's other disposable objects. Call this from a `finally` block so it
 * also runs when the main journey aborts partway through.
 */
export async function runBoundedCleanup(
  tasks: readonly CleanupTask[],
): Promise<CleanupOutcome[]> {
  const results: CleanupOutcome[] = [];
  for (const task of [...tasks].reverse()) {
    try {
      await task.run();
      results.push({ label: task.label, outcome: "cleaned" });
    } catch (error) {
      results.push({
        label: task.label,
        outcome: "failed",
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return results;
}

export function cleanupAllSucceeded(
  results: readonly CleanupOutcome[],
): boolean {
  return results.every((result) => result.outcome === "cleaned");
}

export function describeCleanupFailures(
  results: readonly CleanupOutcome[],
): string {
  return results
    .filter((result) => result.outcome === "failed")
    .map((result) => `${result.label}: ${result.error ?? "unknown error"}`)
    .join("; ");
}

/**
 * Combines the main journey's own failure (if any) with any cleanup
 * failure into a single message, so a cleanup failure is never silently
 * absorbed by an otherwise-successful journey and never hides a real
 * journey failure behind a `finally` block's own throw.
 */
export function combineRunFailures(
  primaryError: unknown,
  cleanupResults: readonly CleanupOutcome[],
): string | null {
  const parts: string[] = [];
  if (primaryError) {
    parts.push(
      `primary failure: ${primaryError instanceof Error ? primaryError.message : String(primaryError)}`,
    );
  }
  if (!cleanupAllSucceeded(cleanupResults)) {
    parts.push(`cleanup failure: ${describeCleanupFailures(cleanupResults)}`);
  }
  return parts.length > 0 ? parts.join("; ") : null;
}

export interface SafeHttpCallRecord {
  stage: string;
  status: number;
  path: string;
}

export interface FindingsReceipt {
  status: "passed" | "failed";
  candidateSha: string;
  runId: string;
  primaryFailure: string | null;
  cleanupFailure: string | null;
  cleanupResults: CleanupOutcome[];
  httpCalls: SafeHttpCallRecord[];
}

/**
 * Scrubs any masked secret, email-shaped token (`@`), or JWT-shaped prefix
 * (`eyJ...`) from a diagnostic string before persisting a failure receipt,
 * while preserving safe HTTP status codes, application error codes, and
 * structured failure reasons.
 */
export function sanitizeDiagnosticText(
  text: string,
  forbidden: readonly string[],
): string {
  let safe = text;
  for (const secret of forbidden) {
    if (secret && secret.trim()) {
      safe = safe.split(secret).join("<redacted>");
    }
  }
  safe = safe.replace(/eyJ[A-Za-z0-9_.-]*/g, "<redacted-jwt>");
  safe = safe.replace(/\S*@\S*/g, "<redacted-email>");
  return safe;
}

/**
 * Builds the `findings.json` run receipt written on every exit path (both
 * pass and failure), preserving safe status, failure reason, LIFO cleanup
 * outcomes, and safe HTTP call metadata without leaking secrets.
 */
export function buildFindingsReceipt(input: {
  candidateSha: string;
  runId: string;
  primaryError: unknown;
  cleanupResults: readonly CleanupOutcome[];
  httpCalls: readonly SafeHttpCallRecord[];
  forbiddenSecrets: readonly string[];
}): FindingsReceipt {
  const sanitizedCleanupResults: CleanupOutcome[] = input.cleanupResults.map(
    (item) => ({
      label: sanitizeDiagnosticText(item.label, input.forbiddenSecrets),
      outcome: item.outcome,
      ...(item.error !== undefined
        ? {
            error: sanitizeDiagnosticText(item.error, input.forbiddenSecrets),
          }
        : {}),
    }),
  );
  const primaryFailure = input.primaryError
    ? sanitizeDiagnosticText(
        input.primaryError instanceof Error
          ? input.primaryError.message
          : String(input.primaryError),
        input.forbiddenSecrets,
      )
    : null;
  const cleanupFailure = cleanupAllSucceeded(sanitizedCleanupResults)
    ? null
    : describeCleanupFailures(sanitizedCleanupResults);
  return {
    status: primaryFailure || cleanupFailure ? "failed" : "passed",
    candidateSha: input.candidateSha,
    runId: input.runId,
    primaryFailure,
    cleanupFailure,
    cleanupResults: sanitizedCleanupResults,
    httpCalls: input.httpCalls.map((entry) => ({
      stage: sanitizeDiagnosticText(entry.stage, input.forbiddenSecrets),
      status: entry.status,
      path: sanitizeDiagnosticText(entry.path, input.forbiddenSecrets),
    })),
  };
}
