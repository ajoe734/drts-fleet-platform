/**
 * Hosted-only verification of the three managed Fleet staff roles
 * (fleet_partner_admin / fleet_partner_ops / fleet_partner_finance) on the
 * real shared dev runtime, for ENTRY-FLEET-HUMAN-ROLE-AUTHORITY-20261026's
 * remaining `same_release_managed_fleet_personas_and_business_isolation_verified`
 * key. Explicit opt-in only (ci-integ.yml `fleet_human_roles` input); never
 * run from a developer machine or this VM.
 *
 * Architecture notes (see linked SA/SD and source for the full citations):
 * - The platform_admin session is minted live, with no stored admin
 *   password, through the existing dev-only control-plane session exchange
 *   (`POST /api/auth/token` with a signed `controlPlaneProxy` assertion,
 *   reached via platform-admin-web's `/control-plane-proxy/*` BFF; see
 *   apps/api/src/modules/auth/auth.controller.ts `issueDevControlPlaneSession`).
 *   This is the same mechanism tests/e2e/operational-document-upload.ts
 *   already uses in deploy-dev.yml's operational acceptance job.
 * - Every call to a Cloud Run service's own origin also needs that
 *   service's Cloud Run invoker id_token, sent in `X-Serverless-Authorization`
 *   (Cloud Run's own alternate IAM-invoker header; see `call()` below) so it
 *   never collides with the *application* bearer (admin or persona session),
 *   which travels in `x-drts-authorization` instead -- or is simply absent
 *   on the few routes (accept-with-password, password-login) that take no
 *   app token at all. This is the same separation
 *   `operationalRoleRequestHeaders()` in operational-document-upload.ts and
 *   every `apps/*\/app/control-plane-proxy/[...path]/route.ts` BFF already
 *   use; putting the invoker token in plain `authorization` instead would
 *   make `BootstrapAuthGuard.populateOpenRouteIdentity`'s `authorization`
 *   fallback (`extractBearerToken`) verify it as an app JWT and reject it
 *   with 401 JWT_INVALID on any open route with no app token.
 * - Fleet staff invitations are real email (FleetInvitationDeliveryService),
 *   sent through the same NotificationDeliveryService/SMTP transport and
 *   recipient allowlist as the existing SR-LIVE-MAIL-001 tenant harness, so
 *   this script reuses that harness's authorized "+invite" mailbox alias
 *   and `drts-dev-smtp-*` GCP secrets read-only (see mailbox-invite.py).
 *   Fleet's invitation response carries no deliveryId, so this script
 *   invites and observes one persona at a time, using IMAP UID order to
 *   find the candidate mail and then binding it to this run's own just-
 *   issued invitation by its exact expiresAt (requireMatchingInvitationExpiry)
 *   so a stale, already-expired mail left over from an earlier aborted run
 *   is never silently accepted as this run's own. Because the mailbox is
 *   shared across runs, the first persona's poll would otherwise return
 *   the oldest unconsumed mail in the mailbox (possibly left over from an
 *   earlier aborted run), not this run's own newest invitation; this
 *   script therefore resolves a baseline UID (resolveBaselineUid) before
 *   issuing any invitation, and the mailbox helper also skips (rather
 *   than fails on) any candidate whose expiry does not match, so it keeps
 *   walking forward instead of refusing and failing the run.
 * - `manageFleetHumanRole` (PUT .../human-roles) only works for a principal
 *   already linked through the Google-OIDC partner callback
 *   (`partner_user_identity_links`); invite+accept-with-password staff have
 *   no such link (apps/api/src/modules/fleet-partner/fleet-partner.service.ts
 *   `manageFleetHumanRole` -> `partnerLinkRepository.find`), so it always
 *   returns 409 FLEET_ROLE_LINK_INVALID for them. There is no atomic
 *   "change role" endpoint for invite+accept-with-password staff; the only
 *   real lifecycle mutation available is `.../members/:id/deactivate`. This
 *   script therefore verifies the 409 boundary directly (proving it is the
 *   product's real boundary, not a bug) and separately exercises "change
 *   role" the only way the product actually supports for this persona
 *   category: deactivate the old membership, then invite the same mailbox
 *   into the same entry with a different roleCode.
 * - Cross-fleet isolation is proven against a real, pre-existing second
 *   Fleet partner's real readiness record (never a fabricated id, and
 *   never a Fleet partner or persona created by this run -- that would be
 *   a new account; see resolveSecondFleetFixtureRefs/
 *   verifySecondFleetReadinessOwnership/expectOtherFleetReadinessBusinessDenied).
 *   `fleet-partner/readiness/*` only allows realms system/partner, so
 *   ownership is instead verified via the admin-scoped driver-affiliation
 *   list (`admin/fleet-partners/*` allows platform too; see auth.policy.ts
 *   resolveRouteAuthPolicy) -- still no persona for that fleet, which
 *   would be a new account -- before any write this run makes (including
 *   this run's own Fleet partner), and before even resolving the invite
 *   mailbox or minting an admin session: when that pre-approved fixture
 *   is not fully configured or it no longer verifies, the whole run ends
 *   there with concrete missing-input evidence instead of fabricating one.
 * - Every pending invitation/membership/entry/Fleet partner this run
 *   itself creates is registered for cleanup at the moment it is created,
 *   so a mid-run abort still runs bounded cleanup (see runBoundedCleanup in
 *   protocol.ts, invoked after `main`'s own try/catch so its own throw is
 *   never an unsafe-finally throw masking the try block's real exception);
 *   a cleanup failure fails this run independently of whether the journey
 *   itself passed.
 */
import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  assertDeactivatedMemberResponse,
  assertDisabledPasswordLoginResponse,
  assertInvitationNotPendingInList,
  assertMembershipDisabledInHumanRoles,
  assertNoLeakedSecretsInEvidence,
  assertRevokedInvitationResponse,
  assertRevokedSessionResponse,
  buildFindingsReceipt,
  combineRunFailures,
  createScopedStaffCleanupHandle,
  isAcceptedPostMutationStatus,
  isDriverAffiliationCurrentlyActive,
  maskLines,
  normalizeApiResponse,
  parseAdminTokenAck,
  parseInviteIssuedIds,
  parseInviteIssuedResponse,
  parseSessionResponse,
  requireCandidateShaHeader,
  requireMatchingInvitationExpiry,
  resolveSecondFleetFixtureRefs,
  resolveSiblingScriptPath,
  runBoundedCleanup,
  syntheticEntrySlug,
  syntheticRunId,
  syntheticStaffPassword,
  type CleanupTask,
  type InviteIssuedIds,
  type InviteIssuedShape,
  type ScopedStaffCleanupHandle,
} from "./protocol";

const evidenceDir = path.resolve(".artifacts/fleet-human-role-hosted");
const evidencePath = path.join(evidenceDir, "journey-evidence.json");
const mailboxHelperPath = resolveSiblingScriptPath(import.meta.url, "./mailbox-invite.py");

export interface Config {
  candidateSha: string;
  apiOrigin: string;
  apiIdToken: string;
  adminOrigin: string;
  adminIdToken: string;
}

function requiredEnv(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`${name} is required`);
  return value;
}

function loadConfig(): Config {
  return {
    candidateSha: requiredEnv("DRTS_CANDIDATE_SHA"),
    apiOrigin: requiredEnv("FLEET_HUMAN_ROLE_API_ORIGIN"),
    apiIdToken: requiredEnv("FLEET_HUMAN_ROLE_API_ID_TOKEN"),
    adminOrigin: requiredEnv("FLEET_HUMAN_ROLE_ADMIN_ORIGIN"),
    adminIdToken: requiredEnv("FLEET_HUMAN_ROLE_ADMIN_ID_TOKEN"),
  };
}

const secretsToMask: string[] = [];
function mask(value: string | undefined | null): string | undefined {
  if (value) secretsToMask.push(value);
  return value ?? undefined;
}

export interface HttpCall {
  stage: string;
  status: number;
  path: string;
}
const httpCalls: HttpCall[] = [];

export async function call(
  config: Config,
  origin: string,
  invokerToken: string,
  stage: string,
  pathname: string,
  init: {
    method?: string;
    body?: unknown;
    appToken?: string;
    stepUpReference?: string;
    fleetPartnerIdHeader?: string;
  } = {},
): Promise<{ status: number; body: unknown }> {
  // The Cloud Run invoker id_token must never travel in `authorization`:
  // BootstrapAuthGuard.populateOpenRouteIdentity falls back to `authorization`
  // when `x-drts-authorization` is absent (see extractBearerToken in
  // apps/api/src/common/auth/bootstrap-auth.guard.ts), so on an OpenRoute
  // call with no appToken (accept-with-password, password-login) a Google
  // id_token placed there gets verified as an app JWT and rejected with 401
  // JWT_INVALID before the controller ever runs. `X-Serverless-Authorization`
  // is Cloud Run's own alternate IAM-invoker header -- already the
  // convention this repo's BFF proxies use for exactly this reason (see
  // apps/*/app/control-plane-proxy/[...path]/route.ts) -- so it carries the
  // invoker proof while leaving `authorization`/`x-drts-authorization` free
  // for the application-level credential.
  const headers: Record<string, string> = {
    "content-type": "application/json",
    "x-serverless-authorization": `Bearer ${invokerToken}`,
  };
  if (init.appToken) headers["x-drts-authorization"] = `Bearer ${init.appToken}`;
  if (init.stepUpReference)
    headers["x-drts-step-up-reference"] = init.stepUpReference;
  if (init.fleetPartnerIdHeader)
    headers["x-fleet-partner-id"] = init.fleetPartnerIdHeader;
  const response = await fetch(new URL(pathname, origin), {
    method: init.method ?? "GET",
    headers,
    body: init.body ? JSON.stringify(init.body) : null,
    signal: AbortSignal.timeout(20_000),
  });
  requireCandidateShaHeader(
    response.headers.get("x-drts-candidate-sha"),
    config.candidateSha,
  );
  httpCalls.push({ stage, status: response.status, path: pathname });
  const text = await response.text();
  // Every real response (success or error) crosses the global
  // SnakeCaseInterceptor/SnakeCaseExceptionFilter; every parser below
  // this point reads camelCase, so normalize here, once, at the HTTP
  // boundary (see normalizeApiResponse in protocol.ts).
  let body: unknown;
  try {
    body = text ? normalizeApiResponse(JSON.parse(text)) : null;
  } catch {
    // Node's JSON.parse error quotes a prefix of the malformed input
    // (e.g. an infra error page), which a cleanup-task failure would
    // otherwise carry verbatim into cleanupResults and on into
    // assertNoLeakedSecretsInEvidence -- aborting main() before
    // findings.json is ever written if that page happened to contain an
    // '@' or JWT-shaped string. Report shape, not content, instead.
    throw new Error(
      `Non-JSON response body (status ${response.status}, length ${text.length})`,
    );
  }
  return { status: response.status, body };
}

export async function mintAdminSession(config: Config): Promise<string> {
  const result = await call(
    config,
    config.adminOrigin,
    config.adminIdToken,
    "mint admin session",
    "/control-plane-proxy/auth/token",
    { method: "POST", body: {} },
  );
  if (!isAcceptedPostMutationStatus(result.status))
    throw new Error(`Admin token exchange returned HTTP ${result.status}`);
  // The ack itself carries no realm/actorType to trust (see parseAdminTokenAck
  // in protocol.ts); authority is proved below by a session readback instead.
  const ack = parseAdminTokenAck(result.body);
  mask(ack.token);
  const session = await getSession(config, ack.token);
  if (
    session.status !== 200 ||
    !session.identity ||
    session.identity.realm !== "platform" ||
    session.identity.actorType !== "platform_admin" ||
    (ack.sessionId !== undefined && session.identity.sessionId !== ack.sessionId)
  )
    throw new Error("Admin token exchange did not return a verified platform_admin session");
  return ack.token;
}

async function issueStepUp(
  config: Config,
  adminToken: string,
  method: string,
  pathname: string,
  reason: string,
): Promise<string> {
  const result = await call(
    config,
    config.apiOrigin,
    config.apiIdToken,
    `step-up ${reason}`,
    "/api/identity/step-up-proofs",
    { method: "POST", appToken: adminToken, body: { method, path: pathname, reason } },
  );
  const data = (result.body as { data?: Record<string, unknown> })?.data;
  if (
    result.status !== 201 ||
    !data ||
    data.required !== true ||
    typeof data.stepUpReference !== "string" ||
    !data.stepUpReference
  )
    throw new Error(`Step-up proof for ${reason} was denied (HTTP ${result.status})`);
  const stepUpReference = data.stepUpReference as string;
  mask(stepUpReference);
  return stepUpReference;
}

async function createDisposableFleetPartner(
  config: Config,
  adminToken: string,
  runId: string,
): Promise<string> {
  const businessRegistrationNo = String(10_000_000 + Math.floor(Math.random() * 89_999_999));
  const result = await call(
    config,
    config.apiOrigin,
    config.apiIdToken,
    "create disposable Fleet partner",
    "/api/admin/fleet-partners",
    {
      method: "POST",
      appToken: adminToken,
      body: {
        legalName: `Synthetic ENTRY-FLEET-HOSTED-VERIFY Co. ${runId}`,
        displayName: `Synthetic Fleet ${runId}`,
        businessRegistrationNo,
        contactName: "Synthetic QA Contact",
        contactPhone: "+886-2-5550-0099",
        partnershipType: "fleet_management",
      },
    },
  );
  const data = (result.body as { data?: { fleetPartnerId?: string } })?.data;
  if (result.status !== 201 || !data || typeof data.fleetPartnerId !== "string" || !data.fleetPartnerId)
    throw new Error(`Creating the disposable Fleet partner returned HTTP ${result.status}`);
  return data.fleetPartnerId;
}

async function createDisposableEntry(
  config: Config,
  adminToken: string,
  input: { tenantId: string; programId: string; entrySlug: string; fleetPartnerId: string; requestId: string },
): Promise<void> {
  const stepUpReference = await issueStepUp(
    config,
    adminToken,
    "POST",
    "/api/platform-admin/partner-entries",
    "Create disposable Fleet partner entry",
  );
  const result = await call(
    config,
    config.apiOrigin,
    config.apiIdToken,
    "create disposable partner entry",
    "/api/platform-admin/partner-entries",
    {
      method: "POST",
      appToken: adminToken,
      stepUpReference,
      body: {
        tenantId: input.tenantId,
        partnerCode: input.requestId,
        partnerType: "fleet_partner",
        programId: input.programId,
        entrySlug: input.entrySlug,
        displayName: `Synthetic ENTRY-FLEET-HOSTED-VERIFY entry ${input.entrySlug}`,
        businessDispatchSubtype: "enterprise_dispatch",
        authMode: "partner_api_key",
        eligibilityMode: "none",
        fleetPartnerId: input.fleetPartnerId,
      },
    },
  );
  const data = (result.body as { data?: { entrySlug?: string; partnerId?: string } })?.data;
  if (
    result.status !== 201 ||
    data?.entrySlug !== input.entrySlug ||
    data?.partnerId !== input.fleetPartnerId
  )
    throw new Error(`Creating the disposable partner entry returned HTTP ${result.status}`);
}

/** `onIssued` fires with the lenient (ids-only) parse the moment a 201 is
 * confirmed -- before the stricter `parseInviteIssuedResponse` below, which
 * can still reject the response for an unrelated field. The caller uses it
 * to register this real, server-created invitation/membership for cleanup
 * immediately, so a later shape-validation failure never leaks it. */
async function inviteFleetStaff(
  config: Config,
  adminToken: string,
  input: { fleetPartnerId: string; entrySlug: string; email: string; roleCode: string },
  onIssued?: (ids: { invitationId: string; membershipId: string }) => void,
): Promise<InviteIssuedShape> {
  const stepUpReference = await issueStepUp(
    config,
    adminToken,
    "POST",
    `/api/admin/fleet-partners/${input.fleetPartnerId}/invitations`,
    `Invite Fleet staff (${input.roleCode})`,
  );
  const result = await call(
    config,
    config.apiOrigin,
    config.apiIdToken,
    `invite ${input.roleCode}`,
    `/api/admin/fleet-partners/${input.fleetPartnerId}/invitations`,
    {
      method: "POST",
      appToken: adminToken,
      stepUpReference,
      body: { entrySlug: input.entrySlug, email: input.email, roleCode: input.roleCode },
    },
  );
  if (result.status !== 201) throw new Error(`Inviting ${input.roleCode} returned HTTP ${result.status}`);
  const ids = parseInviteIssuedIds(result.body);
  if (ids) onIssued?.(ids);
  return parseInviteIssuedResponse(result.body);
}

async function revokeInvitation(
  config: Config,
  adminToken: string,
  input: { fleetPartnerId: string; entrySlug: string; invitationId: string },
): Promise<void> {
  const stepUpReference = await issueStepUp(
    config,
    adminToken,
    "POST",
    `/api/admin/fleet-partners/${input.fleetPartnerId}/invitations/${input.invitationId}/revoke`,
    "Revoke Fleet staff invitation",
  );
  const result = await call(
    config,
    config.apiOrigin,
    config.apiIdToken,
    "revoke invitation",
    `/api/admin/fleet-partners/${input.fleetPartnerId}/invitations/${input.invitationId}/revoke?entrySlug=${encodeURIComponent(input.entrySlug)}`,
    { method: "POST", appToken: adminToken, stepUpReference },
  );
  assertRevokedInvitationResponse(result.status, result.body, input.invitationId);
}

export async function deactivateMember(
  config: Config,
  adminToken: string,
  input: { fleetPartnerId: string; entrySlug: string; membershipId: string },
): Promise<void> {
  const stepUpReference = await issueStepUp(
    config,
    adminToken,
    "POST",
    `/api/admin/fleet-partners/${input.fleetPartnerId}/members/${input.membershipId}/deactivate`,
    "Deactivate Fleet staff membership",
  );
  const result = await call(
    config,
    config.apiOrigin,
    config.apiIdToken,
    "deactivate member",
    `/api/admin/fleet-partners/${input.fleetPartnerId}/members/${input.membershipId}/deactivate?entrySlug=${encodeURIComponent(input.entrySlug)}`,
    { method: "POST", appToken: adminToken, stepUpReference },
  );
  assertDeactivatedMemberResponse(result.status, result.body, input.membershipId);
}

export async function verifyInvitationNotPendingReadback(
  config: Config,
  adminToken: string,
  input: { fleetPartnerId: string; entrySlug: string; invitationId: string },
): Promise<void> {
  const result = await call(
    config,
    config.apiOrigin,
    config.apiIdToken,
    "invitation cleanup readback",
    `/api/admin/fleet-partners/${input.fleetPartnerId}/invitations?entrySlug=${encodeURIComponent(input.entrySlug)}`,
    { appToken: adminToken },
  );
  assertInvitationNotPendingInList(result.status, result.body, input.invitationId);
}

export async function verifyMembershipDisabledReadback(
  config: Config,
  adminToken: string,
  input: { fleetPartnerId: string; entrySlug: string; membershipId: string },
): Promise<void> {
  const result = await call(
    config,
    config.apiOrigin,
    config.apiIdToken,
    "membership cleanup readback",
    `/api/admin/fleet-partners/${input.fleetPartnerId}/human-roles?entrySlug=${encodeURIComponent(input.entrySlug)}`,
    { appToken: adminToken },
  );
  assertMembershipDisabledInHumanRoles(result.status, result.body, input.membershipId);
}

/** Final bounded cleanup for a disposable partner entry: deactivate then
 * revoke (this run's entries are one-shot disposable, so the stronger,
 * terminal revoke is always authorized), then read the platform-admin
 * entry list back to confirm the real record now reports status=revoked. */
async function deactivateAndRevokeEntry(
  config: Config,
  adminToken: string,
  entrySlug: string,
): Promise<void> {
  const deactivateStepUp = await issueStepUp(
    config,
    adminToken,
    "POST",
    `/api/platform-admin/partner-entries/${entrySlug}/deactivate`,
    "Deactivate disposable partner entry",
  );
  const deactivated = await call(
    config,
    config.apiOrigin,
    config.apiIdToken,
    "deactivate partner entry",
    `/api/platform-admin/partner-entries/${entrySlug}/deactivate`,
    { method: "POST", appToken: adminToken, stepUpReference: deactivateStepUp },
  );
  if (!isAcceptedPostMutationStatus(deactivated.status))
    throw new Error(`Deactivating the disposable partner entry returned HTTP ${deactivated.status}`);

  const revokeStepUp = await issueStepUp(
    config,
    adminToken,
    "POST",
    `/api/platform-admin/partner-entries/${entrySlug}/revoke`,
    "Revoke disposable partner entry",
  );
  const revoked = await call(
    config,
    config.apiOrigin,
    config.apiIdToken,
    "revoke partner entry",
    `/api/platform-admin/partner-entries/${entrySlug}/revoke`,
    { method: "POST", appToken: adminToken, stepUpReference: revokeStepUp },
  );
  if (!isAcceptedPostMutationStatus(revoked.status))
    throw new Error(`Revoking the disposable partner entry returned HTTP ${revoked.status}`);

  const readback = await call(
    config,
    config.apiOrigin,
    config.apiIdToken,
    "partner entry cleanup readback",
    "/api/platform-admin/partner-entries",
    { appToken: adminToken },
  );
  const items = (readback.body as { data?: { items?: Array<{ entrySlug?: string; status?: string; activeFlag?: boolean }> } })
    ?.data?.items;
  const found = items?.find((item) => item.entrySlug === entrySlug);
  if (readback.status !== 200 || !found || found.status !== "revoked" || found.activeFlag !== false)
    throw new Error("Partner entry cleanup did not read back status=revoked");
}

/** Final bounded cleanup for a disposable Fleet partner: set active=false,
 * then read the record back to confirm the real record now reports
 * active=false. No step-up rule covers this route (see step-up.policy.ts). */
async function deactivateFleetPartner(
  config: Config,
  adminToken: string,
  fleetPartnerId: string,
): Promise<void> {
  const result = await call(
    config,
    config.apiOrigin,
    config.apiIdToken,
    "deactivate fleet partner",
    `/api/admin/fleet-partners/${fleetPartnerId}`,
    { method: "PUT", appToken: adminToken, body: { active: false } },
  );
  if (result.status !== 200)
    throw new Error(`Deactivating the disposable Fleet partner returned HTTP ${result.status}`);

  const readback = await call(
    config,
    config.apiOrigin,
    config.apiIdToken,
    "fleet partner cleanup readback",
    `/api/admin/fleet-partners/${fleetPartnerId}`,
    { appToken: adminToken },
  );
  const active = (readback.body as { data?: { active?: boolean } })?.data?.active;
  if (readback.status !== 200 || active !== false)
    throw new Error("Fleet partner cleanup did not read back active=false");
}

/** Proves manageFleetHumanRole is correctly scoped to OIDC-linked principals
 * only; invite+accept-with-password staff have no partner_user_identity_link
 * and must always be denied here (see module header). */
async function probeManageFleetHumanRoleDenial(
  config: Config,
  adminToken: string,
  input: { fleetPartnerId: string; entrySlug: string; partnerUserRef: string },
): Promise<void> {
  const stepUpReference = await issueStepUp(
    config,
    adminToken,
    "PUT",
    `/api/admin/fleet-partners/${input.fleetPartnerId}/human-roles`,
    "Probe manageFleetHumanRole OIDC-link boundary",
  );
  const result = await call(
    config,
    config.apiOrigin,
    config.apiIdToken,
    "manageFleetHumanRole boundary probe",
    `/api/admin/fleet-partners/${input.fleetPartnerId}/human-roles`,
    {
      method: "PUT",
      appToken: adminToken,
      stepUpReference,
      body: {
        entrySlug: input.entrySlug,
        partnerUserRef: input.partnerUserRef,
        roleCode: "fleet_partner_admin",
        enabled: true,
      },
    },
  );
  const code = (result.body as { error?: { code?: string } })?.error?.code;
  if (result.status !== 409 || code !== "FLEET_ROLE_LINK_INVALID")
    throw new Error(
      `Expected manageFleetHumanRole to deny an invite+password persona with 409 FLEET_ROLE_LINK_INVALID; got HTTP ${result.status} ${code ?? ""}`,
    );
}

function resolveRecipientEmail(): string {
  const result = spawnSync(
    "python3",
    [mailboxHelperPath],
    { input: JSON.stringify({ mode: "resolve_recipient" }), encoding: "utf-8", timeout: 30_000 },
  );
  if (result.status !== 0 || !result.stdout.trim())
    throw new Error(`Resolving the authorized invite mailbox failed: ${result.stderr.trim()}`);
  const parsed = JSON.parse(result.stdout.trim()) as { recipient?: string };
  if (typeof parsed.recipient !== "string" || !parsed.recipient.includes("@"))
    throw new Error("Resolving the authorized invite mailbox returned an invalid shape");
  mask(parsed.recipient);
  return parsed.recipient;
}

/** Reads the shared mailbox's current highest UID before this run issues
 * its own first invitation, so `min_uid` already excludes any invitation
 * mail an earlier (e.g. aborted) run left unconsumed -- otherwise the
 * first persona's poll would return that oldest leftover mail instead of
 * this run's own. */
function resolveBaselineUid(): number {
  const result = spawnSync(
    "python3",
    [mailboxHelperPath],
    { input: JSON.stringify({ mode: "baseline" }), encoding: "utf-8", timeout: 30_000 },
  );
  if (result.status !== 0 || !result.stdout.trim())
    throw new Error(`Resolving the invite mailbox baseline failed: ${result.stdout.trim() || result.stderr.trim()}`);
  const parsed = JSON.parse(result.stdout.trim()) as { baseline_uid?: number };
  if (typeof parsed.baseline_uid !== "number" || parsed.baseline_uid < 0)
    throw new Error("Resolving the invite mailbox baseline returned an invalid shape");
  return parsed.baseline_uid;
}

/** Polls for the mail IMAP UID order already identifies, skipping any
 * candidate whose parsed expiry does not match `expectedExpiresAt` (this
 * run's own just-issued invitation) instead of accepting it -- the
 * baseline UID above should already exclude mail left over from an
 * earlier aborted run, but this is a second line of defense against
 * exactly that. `requireMatchingInvitationExpiry` re-checks the same
 * binding here as well, so a mismatch can never slip through even if the
 * helper's own skip logic has a defect. */
function pollInvitationMailbox(
  minUid: number,
  expectedExpiresAt: string,
): { uid: number; token: string } {
  const result = spawnSync(
    "python3",
    [mailboxHelperPath],
    {
      input: JSON.stringify({ min_uid: minUid, timeout_seconds: 90, expected_expires_at: expectedExpiresAt }),
      encoding: "utf-8",
      timeout: 120_000,
    },
  );
  if (result.status !== 0 || !result.stdout.trim()) {
    throw new Error(`Mailbox observation failed: ${result.stdout.trim() || result.stderr.trim()}`);
  }
  const parsed = JSON.parse(result.stdout.trim()) as {
    uid?: number;
    token?: string;
    expires_at?: string;
    error?: { stage?: string };
  };
  if (parsed.error) throw new Error(`Mailbox observation failed; stage=${parsed.error.stage}`);
  if (
    typeof parsed.uid !== "number" ||
    typeof parsed.token !== "string" ||
    !parsed.token ||
    typeof parsed.expires_at !== "string" ||
    !parsed.expires_at
  )
    throw new Error("Mailbox observation returned an invalid shape");
  mask(parsed.token);
  requireMatchingInvitationExpiry(parsed.expires_at, expectedExpiresAt);
  return { uid: parsed.uid, token: parsed.token };
}

async function acceptWithPassword(
  config: Config,
  input: { invitationToken: string; password: string },
): Promise<void> {
  const result = await call(
    config,
    config.apiOrigin,
    config.apiIdToken,
    "accept invitation with password",
    "/api/auth/partner/invitation/accept-with-password",
    { method: "POST", body: { invitationToken: input.invitationToken, password: input.password } },
  );
  if (!isAcceptedPostMutationStatus(result.status))
    throw new Error(`accept-with-password returned HTTP ${result.status}`);
}

async function acceptRevokedInvitationExpectDenied(
  config: Config,
  input: { invitationToken: string; password: string },
): Promise<void> {
  const result = await call(
    config,
    config.apiOrigin,
    config.apiIdToken,
    "accept revoked invitation (expect denial)",
    "/api/auth/partner/invitation/accept-with-password",
    { method: "POST", body: { invitationToken: input.invitationToken, password: input.password } },
  );
  const code = (result.body as { error?: { code?: string } })?.error?.code;
  if (result.status !== 403 || code !== "FLEET_STAFF_INVITATION_ACCEPTANCE_DENIED")
    throw new Error(
      `Expected a revoked invitation's accept-with-password to be denied; got HTTP ${result.status} ${code ?? ""}`,
    );
}

export async function passwordLogin(
  config: Config,
  input: { email: string; password: string; partnerId: string },
): Promise<string> {
  const result = await call(
    config,
    config.apiOrigin,
    config.apiIdToken,
    "partner password login",
    "/api/auth/partner/password-login",
    { method: "POST", body: input },
  );
  const data = (result.body as { data?: { accessToken?: string; tokenType?: string } })?.data;
  if (!isAcceptedPostMutationStatus(result.status))
    throw new Error(`password-login returned HTTP ${result.status}`);
  if (!data || typeof data.accessToken !== "string" || !data.accessToken || data.tokenType !== "Bearer")
    throw new Error("password-login did not return a Bearer access token");
  mask(data.accessToken);
  return data.accessToken;
}

export async function passwordLoginExpectDenied(
  config: Config,
  input: { email: string; password: string; partnerId: string },
): Promise<void> {
  const result = await call(
    config,
    config.apiOrigin,
    config.apiIdToken,
    "partner password login (expect denial after disable)",
    "/api/auth/partner/password-login",
    { method: "POST", body: input },
  );
  assertDisabledPasswordLoginResponse(result.status, result.body);
}

export async function getSession(config: Config, personaToken: string) {
  const result = await call(
    config,
    config.apiOrigin,
    config.apiIdToken,
    "get session",
    "/api/auth/session",
    { appToken: personaToken },
  );
  if (result.status !== 200) return { status: result.status, identity: null };
  return { status: result.status, identity: parseSessionResponse(result.body) };
}

export async function getSessionExpectRejected(config: Config, personaToken: string): Promise<void> {
  const result = await call(
    config,
    config.apiOrigin,
    config.apiIdToken,
    "get session (expect denial after deactivate)",
    "/api/auth/session",
    { appToken: personaToken },
  );
  assertRevokedSessionResponse(result.status, result.body);
}

/** This run creates no second Fleet partner and no fourth persona (that
 * would be a new account, which this task's own prompt forbids). A real
 * cross-fleet negative control instead needs an already-existing,
 * already-approved second Fleet partner id and one of its real readiness
 * subjects (a driver id) from outside this run; neither is fabricated or
 * sampled from real operational data. */
async function verifySecondFleetReadinessOwnership(
  config: Config,
  adminToken: string,
  secondFleetPartnerId: string,
  readinessDriverId: string,
): Promise<void> {
  // fleet-partner/readiness/* only allows realms system/partner (see
  // auth.policy.ts resolveRouteAuthPolicy); platform admin is denied there
  // before scopes are even checked, so ownership must instead be read from
  // an admin/fleet-partners/* route, which does allow platform (foundation:read).
  // listFleetPartnerDrivers/listCanonicalFleetPartnerDrivers is the exact
  // same driver-affiliation source supply-readiness.service.ts itself
  // reads to build scopedDriverIds, so this is a real, authoritative
  // ownership proof, not a header echo -- and still no persona is needed
  // for that fleet, which would be a new account.
  const result = await call(
    config,
    config.apiOrigin,
    config.apiIdToken,
    "second fleet driver affiliation readback",
    `/api/admin/fleet-partners/${secondFleetPartnerId}/drivers`,
    { appToken: adminToken },
  );
  const items = (
    result.body as {
      data?: {
        items?: Array<{
          driverId?: string;
          fleetPartnerId?: string;
          effectiveFrom?: string;
          effectiveUntil?: string | null;
        }>;
      };
    }
  )?.data?.items;
  // The admin list is not filtered to currently-active rows (unlike
  // supply-readiness.service.ts's own scopedDriverIds), so an id match
  // alone could accept an already-expired or not-yet-started affiliation.
  const now = new Date().toISOString();
  const owned = items?.some(
    (item) =>
      item.driverId === readinessDriverId &&
      item.fleetPartnerId === secondFleetPartnerId &&
      typeof item.effectiveFrom === "string" &&
      isDriverAffiliationCurrentlyActive(
        {
          driverId: item.driverId,
          fleetPartnerId: item.fleetPartnerId,
          effectiveFrom: item.effectiveFrom,
          effectiveUntil: item.effectiveUntil ?? null,
        },
        now,
      ),
  );
  if (result.status !== 200 || !owned)
    throw new Error(
      `Pre-approved second Fleet partner's readiness driver fixture is not a real, owned affiliation (HTTP ${result.status}); failing closed rather than fabricating ownership`,
    );
}

/** Proves the real business boundary -- not a header-selector mismatch --
 * denies Fleet A's own persona, querying under its own real scope, the
 * second fleet's real readiness record. READINESS_SUBJECT_NOT_FOUND here
 * is a genuine cross-fleet isolation proof, not an ambiguous one, because
 * verifySecondFleetReadinessOwnership already confirmed this exact id is
 * real and belongs to a different, real Fleet partner; the fabricated id
 * this replaces could never prove that, since its 404 could mean either. */
async function expectOtherFleetReadinessBusinessDenied(
  config: Config,
  personaToken: string,
  ownFleetPartnerId: string,
  otherFleetsReadinessDriverId: string,
): Promise<void> {
  const result = await call(
    config,
    config.apiOrigin,
    config.apiIdToken,
    "cross-fleet readiness business denial (own scope)",
    `/api/fleet-partner/readiness/drivers/${otherFleetsReadinessDriverId}`,
    { appToken: personaToken, fleetPartnerIdHeader: ownFleetPartnerId },
  );
  const code = (result.body as { error?: { code?: string } })?.error?.code;
  if (result.status !== 404 || code !== "READINESS_SUBJECT_NOT_FOUND")
    throw new Error(
      `Expected a real readiness record owned by a different, real Fleet partner to be denied under this fleet's own scope with 404 READINESS_SUBJECT_NOT_FOUND; got HTTP ${result.status} ${code ?? ""}`,
    );
}

interface Probe {
  label: string;
  stage: string;
  pathname: string;
  method?: string;
  body?: unknown;
  fleetPartnerIdHeader?: string;
}

async function expectStatus(
  config: Config,
  personaToken: string,
  probe: Probe,
  expected: number[],
): Promise<void> {
  const result = await call(config, config.apiOrigin, config.apiIdToken, probe.stage, probe.pathname, {
    method: probe.method ?? "GET",
    appToken: personaToken,
    ...(probe.body !== undefined ? { body: probe.body } : {}),
    ...(probe.fleetPartnerIdHeader !== undefined
      ? { fleetPartnerIdHeader: probe.fleetPartnerIdHeader }
      : {}),
  });
  if (!expected.includes(result.status))
    throw new Error(
      `${probe.label}: expected HTTP ${expected.join("/")}, got ${result.status}`,
    );
}

async function main(): Promise<void> {
  const config = loadConfig();
  const runId = syntheticRunId(config.candidateSha);
  const tenantId = "tenant-demo-001";
  const programId = `${runId}-program`;
  const findings: Record<string, string> = {};
  mkdirSync(evidenceDir, { recursive: true });

  const cleanup: CleanupTask[] = [];
  function registerCleanup(label: string, run: () => Promise<void>): void {
    cleanup.push({ label, run });
  }

  let primaryError: unknown = null;
  try {
    // Fail closed before any write, before even resolving the invite
    // mailbox or minting an admin session: a real cross-fleet negative
    // control needs an already-existing, already-approved second Fleet
    // partner id and one of its real readiness subjects from outside this
    // run (this run creates no second Fleet partner and no fourth persona
    // -- that would be a new account, which this task's own prompt
    // forbids). This is a pure, deterministic check -- it can run first.
    const fixtureRefs = resolveSecondFleetFixtureRefs(
      process.env.FLEET_HUMAN_ROLE_SECOND_FLEET_PARTNER_ID,
      process.env.FLEET_HUMAN_ROLE_SECOND_FLEET_READINESS_DRIVER_ID,
    );
    if (!fixtureRefs.ok)
      throw new Error(
        `Missing input: pre-approved second Fleet partner fixture is not fully configured (${fixtureRefs.missing.join(", ")}); failing closed before any write rather than creating a new Fleet partner/account`,
      );
    const { fleetPartnerId: secondFleetPartnerId, readinessDriverId: secondFleetReadinessDriverId } = fixtureRefs;

    const recipientEmail = resolveRecipientEmail();
    const adminToken = await mintAdminSession(config);

    // Verified as soon as an admin session exists, still before this
    // run's own Fleet partner/entries/personas are created: confirms the
    // pre-approved fixture is still a real, existing readiness record
    // under its own real scope, not merely a configured string.
    await verifySecondFleetReadinessOwnership(
      config,
      adminToken,
      secondFleetPartnerId,
      secondFleetReadinessDriverId,
    );

    const fleetPartnerId = await createDisposableFleetPartner(config, adminToken, runId);
    registerCleanup(`deactivate fleet partner (${fleetPartnerId})`, () =>
      deactivateFleetPartner(config, adminToken, fleetPartnerId),
    );
    const adminEntry = syntheticEntrySlug(runId, "admin");
    const opsEntry = syntheticEntrySlug(runId, "ops");
    const financeEntry = syntheticEntrySlug(runId, "finance");
    const revokeEntry = syntheticEntrySlug(runId, "revoke");
    const changeRoleEntry = syntheticEntrySlug(runId, "change-role");
    for (const entrySlug of [adminEntry, opsEntry, financeEntry, revokeEntry, changeRoleEntry]) {
      await createDisposableEntry(config, adminToken, {
        tenantId,
        programId,
        entrySlug,
        fleetPartnerId,
        requestId: `${runId}-${entrySlug}`,
      });
      registerCleanup(`deactivate+revoke entry ${entrySlug}`, () =>
        deactivateAndRevokeEntry(config, adminToken, entrySlug),
      );
    }
    findings.disposable_fixture = `fleetPartnerId=${fleetPartnerId} entries=5`;

    interface Persona {
      label: string;
      entrySlug: string;
      roleCode: string;
      password: string;
      token?: string;
      principalId?: string;
      membershipId?: string;
    }
    const personas: Persona[] = [
      { label: "admin", entrySlug: adminEntry, roleCode: "fleet_partner_admin", password: syntheticStaffPassword() },
      { label: "ops", entrySlug: opsEntry, roleCode: "fleet_partner_ops", password: syntheticStaffPassword() },
      { label: "finance", entrySlug: financeEntry, roleCode: "fleet_partner_finance", password: syntheticStaffPassword() },
    ];
    for (const persona of personas) mask(persona.password);

    function registerStaffCleanup(
      label: string,
      targetFleetPartnerId: string,
      entrySlug: string,
      ids: InviteIssuedIds,
    ): ScopedStaffCleanupHandle {
      const handle = createScopedStaffCleanupHandle(ids);
      cleanup.push(
        handle.toCleanupTask(label, {
          deactivateMember: (membershipId) =>
            deactivateMember(config, adminToken, {
              fleetPartnerId: targetFleetPartnerId,
              entrySlug,
              membershipId,
            }),
          verifyInvitationNotPending: (invitationId) =>
            verifyInvitationNotPendingReadback(config, adminToken, {
              fleetPartnerId: targetFleetPartnerId,
              entrySlug,
              invitationId,
            }),
          verifyMembershipDisabled: (membershipId) =>
            verifyMembershipDisabledReadback(config, adminToken, {
              fleetPartnerId: targetFleetPartnerId,
              entrySlug,
              membershipId,
            }),
          verifySessionRejected: (token) =>
            getSessionExpectRejected(config, token),
        }),
      );
      return handle;
    }

    let minUid = resolveBaselineUid();
    async function inviteAcceptLogin(
      targetFleetPartnerId: string,
      entrySlug: string,
      roleCode: string,
      password: string,
    ): Promise<{ token: string; principalId: string; membershipId: string }> {
      let cleanupHandle: ScopedStaffCleanupHandle | undefined;
      const issued = await inviteFleetStaff(
        config,
        adminToken,
        { fleetPartnerId: targetFleetPartnerId, entrySlug, email: recipientEmail, roleCode },
        // Fires the instant the 201 is confirmed, before the stricter
        // parseInviteIssuedResponse below can reject the response for an
        // unrelated field (e.g. a missing expiresAt): the membership
        // already exists server-side once 201 is returned, so cleanup
        // must be registered here, not after inviteFleetStaff's own
        // return, or a shape defect elsewhere would leak it uncleaned.
        // The scoped handle tracks invitationId, membershipId, and (once
        // passwordLogin succeeds) issuedToken, running deactivateMember ->
        // invitation/membership readback -> session rejection in LIFO order
        // across all mid-run abort windows (after invite, after accept
        // before login, and after login).
        (ids) => {
          cleanupHandle = registerStaffCleanup(
            `deactivate member (${roleCode} in ${entrySlug})`,
            targetFleetPartnerId,
            entrySlug,
            ids,
          );
        },
      );
      if (issued.deliveryOutcome !== "sent")
        throw new Error(`Invitation for ${roleCode} at ${entrySlug} was not sent (outcome=${issued.deliveryOutcome})`);
      const observation = pollInvitationMailbox(minUid, issued.expiresAt);
      minUid = observation.uid;
      await acceptWithPassword(config, { invitationToken: observation.token, password });
      const token = await passwordLogin(config, { email: recipientEmail, password, partnerId: entrySlug });
      cleanupHandle?.setIssuedToken(token);
      const session = await getSession(config, token);
      if (
        !session.identity ||
        session.identity.realm !== "partner" ||
        session.identity.partnerEntrySlug !== entrySlug
      )
        throw new Error(`Session for ${roleCode} at ${entrySlug} did not resolve the expected entry`);
      return { token, principalId: session.identity.principalId, membershipId: issued.membershipId };
    }

    for (const persona of personas) {
      const result = await inviteAcceptLogin(fleetPartnerId, persona.entrySlug, persona.roleCode, persona.password);
      persona.token = result.token;
      persona.principalId = result.principalId;
      persona.membershipId = result.membershipId;
    }
    findings.invited_and_logged_in = "3/3 personas";

    const [adminPersona, opsPersona, financePersona] = personas as [Persona, Persona, Persona];
    const encodedFleetPartnerId = encodeURIComponent(fleetPartnerId);

    await expectStatus(config, adminPersona.token!, { label: "admin drivers", stage: "admin-drivers", pathname: "/api/fleet-partner/drivers", fleetPartnerIdHeader: fleetPartnerId }, [200]);
    await expectStatus(config, adminPersona.token!, { label: "admin vehicles", stage: "admin-vehicles", pathname: "/api/fleet-partner/vehicles", fleetPartnerIdHeader: fleetPartnerId }, [200]);
    await expectStatus(config, adminPersona.token!, { label: "admin statements", stage: "admin-statements", pathname: "/api/fleet-partner/statements", fleetPartnerIdHeader: fleetPartnerId }, [200]);

    await expectStatus(config, opsPersona.token!, { label: "ops drivers", stage: "ops-drivers", pathname: "/api/fleet-partner/drivers", fleetPartnerIdHeader: fleetPartnerId }, [200]);
    await expectStatus(config, opsPersona.token!, { label: "ops training summary", stage: "ops-training-summary", pathname: `/api/fleet-partner/training/summary?fleetPartnerId=${encodedFleetPartnerId}` }, [200]);
    await expectStatus(config, opsPersona.token!, { label: "ops training roster", stage: "ops-training-roster", pathname: `/api/fleet-partner/training/roster?fleetPartnerId=${encodedFleetPartnerId}` }, [200]);
    await expectStatus(config, opsPersona.token!, { label: "ops statements (denied)", stage: "ops-statements-denied", pathname: "/api/fleet-partner/statements", fleetPartnerIdHeader: fleetPartnerId }, [403]);

    await expectStatus(config, financePersona.token!, { label: "finance statements", stage: "finance-statements", pathname: "/api/fleet-partner/statements", fleetPartnerIdHeader: fleetPartnerId }, [200]);
    await expectStatus(config, financePersona.token!, { label: "finance drivers (denied)", stage: "finance-drivers-denied", pathname: "/api/fleet-partner/drivers", fleetPartnerIdHeader: fleetPartnerId }, [403]);
    await expectStatus(config, financePersona.token!, { label: "finance vehicles (denied)", stage: "finance-vehicles-denied", pathname: "/api/fleet-partner/vehicles", fleetPartnerIdHeader: fleetPartnerId }, [403]);
    findings.role_differences = "admin/ops/finance positive+negative read checks passed";

    // Cross-fleet isolation, proven against the real readiness record
    // whose ownership was already verified above (before any write this
    // run makes) rather than a fabricated driver id: a fabricated id's 404
    // cannot distinguish "missing" from "owned by another real Fleet
    // partner" (see the gap this replaces). Fleet A's existing admin
    // persona, querying under its own real scope (not a header mismatch),
    // is denied that same real record with the real business boundary
    // (READINESS_SUBJECT_NOT_FOUND) -- never an unknown id, a same-fleet
    // role denial, or a merely-empty list.
    await expectOtherFleetReadinessBusinessDenied(
      config,
      adminPersona.token!,
      fleetPartnerId,
      secondFleetReadinessDriverId,
    );
    findings.cross_partner_denied =
      "pre-approved second Fleet partner's real readiness record verified under its own scope before any write; fleet A's existing persona denied that same real record under its own scope (404 READINESS_SUBJECT_NOT_FOUND)";

    await probeManageFleetHumanRoleDenial(config, adminToken, {
      fleetPartnerId,
      entrySlug: adminEntry,
      partnerUserRef: adminPersona.principalId!,
    });
    findings.manage_fleet_human_role_boundary =
      "409 FLEET_ROLE_LINK_INVALID confirmed for an invite+accept-with-password persona";

    // "Revoke": a disposable 4th invitation, revoked before it is ever
    // accepted; the mailbox is still polled so the negative assertion
    // exercises the real accept-with-password rejection path, not just the
    // revoke call's own 200.
    const revokeIssued = await inviteFleetStaff(
      config,
      adminToken,
      { fleetPartnerId, entrySlug: revokeEntry, email: recipientEmail, roleCode: "fleet_partner_ops" },
      (ids) => {
        registerStaffCleanup(
          `deactivate member (revoke-lifecycle in ${revokeEntry})`,
          fleetPartnerId,
          revokeEntry,
          ids,
        );
      },
    );
    const revokeObservation = pollInvitationMailbox(minUid, revokeIssued.expiresAt);
    minUid = revokeObservation.uid;
    await revokeInvitation(config, adminToken, {
      fleetPartnerId,
      entrySlug: revokeEntry,
      invitationId: revokeIssued.invitationId,
    });
    await acceptRevokedInvitationExpectDenied(config, {
      invitationToken: revokeObservation.token,
      password: syntheticStaffPassword(),
    });
    findings.lifecycle_revoke = "revoked invitation's accept-with-password denied (403 FLEET_STAFF_INVITATION_ACCEPTANCE_DENIED)";

    // "Change role": the only product-supported lifecycle for an
    // invite+accept-with-password persona is deactivate, then re-invite the
    // same mailbox into the same entry with a different roleCode (see
    // module header). Uses its own disposable entry so it does not disturb
    // the admin persona's still-needed session above.
    const changeRolePassword = syntheticStaffPassword();
    mask(changeRolePassword);
    const beforeChange = await inviteAcceptLogin(fleetPartnerId, changeRoleEntry, "fleet_partner_finance", changeRolePassword);
    await expectStatus(config, beforeChange.token, { label: "change-role before: drivers (denied)", stage: "change-role-before-drivers", pathname: "/api/fleet-partner/drivers", fleetPartnerIdHeader: fleetPartnerId }, [403]);
    await deactivateMember(config, adminToken, { fleetPartnerId, entrySlug: changeRoleEntry, membershipId: beforeChange.membershipId });
    await getSessionExpectRejected(config, beforeChange.token);
    await passwordLoginExpectDenied(config, { email: recipientEmail, password: changeRolePassword, partnerId: changeRoleEntry });
    const afterChangePassword = syntheticStaffPassword();
    mask(afterChangePassword);
    const afterChange = await inviteAcceptLogin(fleetPartnerId, changeRoleEntry, "fleet_partner_admin", afterChangePassword);
    await expectStatus(config, afterChange.token, { label: "change-role after: drivers (now allowed)", stage: "change-role-after-drivers", pathname: "/api/fleet-partner/drivers", fleetPartnerIdHeader: fleetPartnerId }, [200]);
    findings.lifecycle_change_role =
      "deactivate + re-invite with a new roleCode (no atomic change-role endpoint exists for this persona category): finance->403 drivers, then admin->200 drivers; revoked session rejected (401 JWT_INVALID) and disabled password-login denied (401 AUTHENTICATION_FAILED)";

    // Cleanup: deactivate every membership this run created and revoke any
    // invitation still pending, then read the final state back.
    await deactivateMember(config, adminToken, { fleetPartnerId, entrySlug: adminEntry, membershipId: adminPersona.membershipId! });
    await deactivateMember(config, adminToken, { fleetPartnerId, entrySlug: opsEntry, membershipId: opsPersona.membershipId! });
    await deactivateMember(config, adminToken, { fleetPartnerId, entrySlug: financeEntry, membershipId: financePersona.membershipId! });
    await deactivateMember(config, adminToken, { fleetPartnerId, entrySlug: changeRoleEntry, membershipId: afterChange.membershipId });
    for (const token of [adminPersona.token!, opsPersona.token!, financePersona.token!, afterChange.token]) {
      await getSessionExpectRejected(config, token);
    }
    findings.cleanup = "4/4 memberships deactivated; revoked sessions rejected on readback (401 JWT_INVALID)";

    const evidence = { findings, httpCalls, candidateSha: config.candidateSha, runId };
    assertNoLeakedSecretsInEvidence(evidence, secretsToMask);
    writeFileSync(evidencePath, JSON.stringify(evidence, null, 2) + "\n");
  } catch (error) {
    primaryError = error;
  }

  // Runs on every exit path -- success, an assertion failure above, or an
  // abort mid-invite/mid-accept/mid-login -- so this run's own pending
  // invitations, memberships, sessions, entries and Fleet partner(s) are
  // always bounded, never left behind for a later run to collide with. Kept
  // outside a `finally` so this function's own throw below is never an
  // unsafe-finally throw masking the try block's real exception.
  // Written as "findings.json" (not a separate "cleanup-evidence.json")
  // because that is the name ci-integ.yml's secret scan and
  // upload-artifact allowlist already carry for this job; a mid-run abort
  // or denial-contract failure must still have its safe failure status,
  // reason, and LIFO cleanup results reach the downloadable CI artifact.
  const cleanupResults = await runBoundedCleanup(cleanup);
  const maskFile = path.join(evidenceDir, "mask-registration.txt");
  writeFileSync(maskFile, maskLines(secretsToMask).join("\n") + "\n");
  const findingsReceipt = buildFindingsReceipt({
    candidateSha: config.candidateSha,
    runId,
    primaryError,
    cleanupResults,
    httpCalls,
    forbiddenSecrets: secretsToMask,
  });
  assertNoLeakedSecretsInEvidence(findingsReceipt, secretsToMask);
  writeFileSync(
    path.join(evidenceDir, "findings.json"),
    JSON.stringify(findingsReceipt, null, 2) + "\n",
  );

  const failureMessage = combineRunFailures(primaryError, cleanupResults);
  if (failureMessage) throw new Error(failureMessage);
}

const isDirectExecution =
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isDirectExecution) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
