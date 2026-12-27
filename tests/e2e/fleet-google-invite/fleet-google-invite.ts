/**
 * Pure, side-effect-free logic for the shared-dev Fleet Google login invite
 * workflow mode (send, readback, deactivate).
 *
 * All external boundaries (API calls, deployment metadata, gcloud, Cloud Run
 * logs, clock) are injected so offline unit tests can exercise every guard,
 * happy path, and negative path without network access.
 *
 * Never embeds or returns raw emails, tokens, invite links, OAuth codes/states,
 * raw Google subjects, or cookie values in errors, receipts, or summaries.
 */
import {
  findEvidenceLeaks,
  liveOrigin,
  type LiveApi,
  type LiveEnv,
  type LiveService,
  type RuntimeRow,
  type RuntimeSnapshot,
} from "../agency-portal-business/shared-dev-password-journey-live";
import {
  normalizeApiResponse,
  requireCandidateShaHeader,
} from "../fleet-human-role-hosted/protocol";

export const SHARED_DEV_PROJECT = "drts-dev-devcc-20260825";
export const SHARED_DEV_REGION = "us-central1";
export const ALLOWED_FLEET_PARTNER_ID = "fleet-demo-001";
export const ALLOWED_FLEET_ENTRY_SLUG = "fleet-demo-001";
export const FLEET_INVITE_ROLE_CODE = "fleet_partner_ops";
export const ALLOWLIST_SECRET_NAME = "drts-dev-smtp-recipient-allowlist";
export const FLEET_GOOGLE_INVITE_SCHEMA = "fleet-google-invite/v1";
export const CLOUD_RUN_LOG_LIMIT = 1000;

const API_SERVICE_NAME = "drts-dev-api";
const FLEET_SERVICE_NAME = "drts-dev-fleet-partner-portal-web";
const ADMIN_SERVICE_NAME = "drts-dev-platform-admin-web";

const FULL_SHA_RE = /^[0-9a-f]{40}$/;
const ISO_UTC_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/;
const SAFE_ID_RE = /^[A-Za-z0-9_-]+$/;
const SAFE_ERROR_CODE_RE = /^[A-Z0-9_]+$/;
const API_REVISION_RE = /^drts-dev-api-[a-z0-9-]+$/;
const FLEET_REVISION_RE = /^drts-dev-fleet-partner-portal-web-[a-z0-9-]+$/;
const ADMIN_REVISION_RE = /^drts-dev-platform-admin-web-[a-z0-9-]+$/;
const SINGLE_EMAIL_RE =
  /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9-]+(?:\.[a-z0-9-]+)+$/i;

export type FleetGoogleInviteAction = "send" | "readback" | "deactivate";

/** Message is always fixed, redacted, and safe for public logs. */
export class FleetGoogleInviteError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "FleetGoogleInviteError";
  }
}

export interface ValidatedTargetEnv {
  action: FleetGoogleInviteAction;
  expectedSha: string;
  inviteeEmail: string;
  fleetPartnerId: typeof ALLOWED_FLEET_PARTNER_ID;
  fleetEntrySlug: typeof ALLOWED_FLEET_ENTRY_SLUG;
  since: string | null;
  membershipId: string | null;
}

export interface GcloudDependencies {
  gcloudJson: (...args: string[]) => Promise<unknown>;
  readSecret: (name: string, version: string) => Promise<string>;
}

export interface DeploymentChecker {
  readRow(service: LiveService): Promise<RuntimeRow>;
}

export interface CloudRunLogQuery {
  serviceName: string;
  revision: string;
  startIso: string;
  endIso: string;
}

export interface SanitizedRequestLog {
  insertId: string;
  timestamp: string;
  service: string;
  revision: string;
  method: string;
  pathname: string;
  status: number;
  hasTokenQuery: boolean;
  latencyMs?: number;
}

export type ReadCloudRunLogs = (
  query: CloudRunLogQuery,
) => Promise<SanitizedRequestLog[]>;

export interface FleetStaffInvitationItem {
  invitationId: string;
  membershipId: string;
  fleetPartnerId: string;
  entrySlug: string;
  email: string;
  roleCode: string;
  deliveryStatus: string;
  expiresAt: string;
  acceptedAt: string | null;
  revokedAt: string | null;
  createdAt: string;
}

export interface FleetHumanRoleItem {
  entrySlug: string;
  principalId: string;
  membershipId: string;
  roleCode: string;
  status: string;
  validTo: string | null;
}

export interface SessionSummaryItem {
  sessionId: string;
  principalId: string;
  actorType: string | null;
  actorId: string | null;
  realm: string;
  partnerId: string | null;
  status: string;
  authTime: string | null;
  authMethods: string[];
  tokenVersion: number | null;
  createdAt: string | null;
  updatedAt: string | null;
}

export interface SecurityEventItem {
  eventId: string;
  occurredAt: string;
  eventType: string;
  eventFamily: string | null;
  outcome: string;
  reasonCode: string | null;
  actorId: string | null;
  actorType: string | null;
  subjectIdHash: string | null;
  realm: string;
  partnerId: string | null;
  targetId: string | null;
  sessionId: string | null;
  tokenIdHash: string | null;
  afterSummary: Record<string, unknown> | null;
}

export interface BaseReceipt {
  schema: typeof FLEET_GOOGLE_INVITE_SCHEMA;
  action: FleetGoogleInviteAction | "preflight";
  target: {
    project: typeof SHARED_DEV_PROJECT;
    region: typeof SHARED_DEV_REGION;
    fleetPartnerId: typeof ALLOWED_FLEET_PARTNER_ID;
    fleetEntrySlug: typeof ALLOWED_FLEET_ENTRY_SLUG;
    roleCode: typeof FLEET_INVITE_ROLE_CODE;
  };
  expectedSha: string;
  apiRevision: string;
  fleetRevision: string;
  generatedAt: string;
}

export interface PreflightReceipt extends BaseReceipt {
  action: "preflight";
  requestedAction: FleetGoogleInviteAction;
  outcome: "passed";
  allowlistChecked: boolean;
  allowlistSecretVersion: string | null;
}

export interface SendReceipt extends BaseReceipt {
  action: "send";
  outcome: "sent" | "delivery_failed" | "blocked_precondition" | "send_failed" | "uncertain_after_send";
  reason: string | null;
  httpStatus: number | null;
  errorCode: string | null;
  postAttempts: number;
  allowlistSecretVersion: string;
  invitationId: string | null;
  membershipId: string | null;
  principalId: string | null;
  deliveryStatus: string | null;
  deliveryOutcome: string | null;
  sentAt: string | null;
  expiresAt: string | null;
}

type PriorLogin = "yes" | "no" | "unknown";
type LoginRoute = "invitation" | "ordinary";

interface DenialReadback {
  status: "ok" | "partial" | "unavailable";
  events: {
    occurredAt: string;
    eventType: string;
    reasonCode: string;
    login: LoginRoute;
    account: string;
    priorLogin?: { tenant: PriorLogin; agency: PriorLogin };
  }[];
  requests: {
    timestamp: string;
    method: string;
    pathname: string;
    status: number;
    login?: LoginRoute;
  }[];
}

export interface ReadbackReceipt extends BaseReceipt {
  action: "readback";
  outcome: "established" | "not_established";
  established: boolean;
  unmetReasons: string[];
  windowStart: string | null;
  readbackStartedAt: string;
  denialReadback: DenialReadback | null;
  invitation: {
    invitationId: string;
    membershipId: string;
    principalId: string | null;
    memberStatus: string | null;
    deliveryStatus: string;
    createdAt: string;
    expiresAt: string;
    acceptedAt: string | null;
    revokedAt: string | null;
  } | null;
  invitationAccept: {
    eventId: string;
    occurredAt: string;
    issuedEventId: string | null;
    issuedAt: string | null;
    sessionId: string | null;
  } | null;
  ordinaryGoogleLogin: {
    eventId: string;
    occurredAt: string;
    mfaVerified: boolean;
    mfaPolicy: string;
    sessionId: string | null;
    sessionStatus: string | null;
    sessionCreatedAt: string | null;
    sessionAuthTime: string | null;
    sessionTokenVersion: number | null;
  } | null;
  sameRevisionCallbacks: {
    fleetLoginStart: SanitizedRequestLog | null;
    apiLoginStart: SanitizedRequestLog | null;
    fleetCallback: SanitizedRequestLog | null;
    apiCallback: SanitizedRequestLog | null;
  };
  sameRevisionPostLoginSessionReadback: {
    apiSessionReadback: SanitizedRequestLog | null;
    fleetCorroboration: SanitizedRequestLog | null;
  };
  cookieAttributeEvidenceNote: string;
}

export interface DeactivateReceipt extends BaseReceipt {
  action: "deactivate";
  outcome: "deactivated" | "already_disabled" | "verification_failed";
  alreadyDisabled: boolean;
  verifiedDisabled: boolean;
  membershipId: string;
  principalId: string;
  revokedInvitationIds: string[];
  remainingPendingInvitations: number;
  remainingActiveSessions: number;
}

export type FleetGoogleInviteReceipt =
  | PreflightReceipt
  | SendReceipt
  | ReadbackReceipt
  | DeactivateReceipt;

export interface ActionResult<T extends FleetGoogleInviteReceipt> {
  receipt: T;
  exitCode: 0 | 1;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function asString(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function asNonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0
    ? value.trim()
    : null;
}

function parseTimestampMs(raw: string | null | undefined): number {
  if (!raw) return Number.NaN;
  const normalized = raw
    .replace(/(\.\d{6})\d+/, "$1")
    .replace(/Z$/, "+00:00");
  return Date.parse(normalized);
}

function isSafeCode(value: unknown): string | null {
  if (typeof value !== "string") return null;
  return SAFE_ERROR_CODE_RE.test(value) ? value : null;
}

// ---------------------------------------------------------------------------
// Input & secret validation
// ---------------------------------------------------------------------------

export function parseInviteeEmail(raw: string | undefined): string {
  const trimmed = raw?.trim() ?? "";
  if (!trimmed) {
    throw new FleetGoogleInviteError(
      "missing_invitee_email",
      "FLEET_GOOGLE_INVITEE_EMAIL secret is required.",
    );
  }
  if (
    trimmed.length > 254 ||
    /[\s,;<>\r\n]/.test(trimmed) ||
    trimmed.split("@").length !== 2 ||
    !SINGLE_EMAIL_RE.test(trimmed)
  ) {
    throw new FleetGoogleInviteError(
      "invalid_invitee_email",
      "FLEET_GOOGLE_INVITEE_EMAIL must contain a single valid email address.",
    );
  }
  return trimmed.toLowerCase();
}

export function validateTargetEnv(
  env: LiveEnv,
  requestedAction?: string,
): ValidatedTargetEnv {
  if (env.GITHUB_ACTIONS !== "true") {
    throw new FleetGoogleInviteError(
      "hosted_runner_required",
      "Only the hosted workflow may run the Fleet Google invite mode.",
    );
  }
  if (
    env.DEV_GCP_PROJECT_ID !== SHARED_DEV_PROJECT ||
    env.DEV_GCP_REGION !== SHARED_DEV_REGION
  ) {
    throw new FleetGoogleInviteError(
      "invalid_target_project",
      "Not the shared dev project and region.",
    );
  }
  const expectedSha = env.EXPECTED_RUNTIME_SHA?.trim() ?? "";
  if (!FULL_SHA_RE.test(expectedSha)) {
    throw new FleetGoogleInviteError(
      "invalid_expected_sha",
      "EXPECTED_RUNTIME_SHA must be a full 40-character commit SHA.",
    );
  }
  if (
    env.PWD_JOURNEY_FLEET_PARTNER_ID !== ALLOWED_FLEET_PARTNER_ID ||
    env.PWD_JOURNEY_FLEET_ENTRY_SLUG !== ALLOWED_FLEET_ENTRY_SLUG
  ) {
    throw new FleetGoogleInviteError(
      "invalid_fleet_target",
      "Fleet Google invite mode is restricted to fleet-demo-001.",
    );
  }
  const rawAction = (requestedAction ?? env.FLEET_GOOGLE_INVITE_ACTION ?? "").trim();
  if (rawAction !== "send" && rawAction !== "readback" && rawAction !== "deactivate") {
    throw new FleetGoogleInviteError(
      "invalid_action",
      "FLEET_GOOGLE_INVITE_ACTION must be send, readback, or deactivate.",
    );
  }
  const rawSince = env.FLEET_GOOGLE_INVITE_SINCE?.trim() ?? "";
  let since: string | null = null;
  if (rawSince) {
    if (!ISO_UTC_RE.test(rawSince) || !Number.isFinite(Date.parse(rawSince))) {
      throw new FleetGoogleInviteError(
        "invalid_since",
        "FLEET_GOOGLE_INVITE_SINCE must be an ISO-8601 UTC timestamp.",
      );
    }
    since = rawSince;
  }
  const rawMembershipId = env.FLEET_GOOGLE_INVITE_MEMBERSHIP_ID?.trim() ?? "";
  let membershipId: string | null = null;
  if (rawMembershipId) {
    if (!SAFE_ID_RE.test(rawMembershipId)) {
      throw new FleetGoogleInviteError(
        "invalid_membership_id",
        "FLEET_GOOGLE_INVITE_MEMBERSHIP_ID contains unsupported characters.",
      );
    }
    membershipId = rawMembershipId;
  }
  if (rawAction === "deactivate" && !membershipId) {
    throw new FleetGoogleInviteError(
      "missing_membership_id",
      "FLEET_GOOGLE_INVITE_MEMBERSHIP_ID is required for deactivate.",
    );
  }
  const inviteeEmail = parseInviteeEmail(env.FLEET_GOOGLE_INVITEE_EMAIL);
  return {
    action: rawAction,
    expectedSha,
    inviteeEmail,
    fleetPartnerId: ALLOWED_FLEET_PARTNER_ID,
    fleetEntrySlug: ALLOWED_FLEET_ENTRY_SLUG,
    since,
    membershipId,
  };
}

// ---------------------------------------------------------------------------
// Runtime snapshot & revision parity
// ---------------------------------------------------------------------------

export function verifyRuntimeSnapshot(
  snapshot: RuntimeSnapshot,
  expectedSha: string,
): void {
  const checks: readonly [LiveService, string, RegExp][] = [
    ["api", API_SERVICE_NAME, API_REVISION_RE],
    ["fleet", FLEET_SERVICE_NAME, FLEET_REVISION_RE],
    ["admin", ADMIN_SERVICE_NAME, ADMIN_REVISION_RE],
  ];
  for (const [service, serviceName, revisionRe] of checks) {
    const row = snapshot[service];
    if (!row) {
      throw new FleetGoogleInviteError(
        "runtime_snapshot_missing",
        `Missing runtime snapshot entry for ${serviceName}.`,
      );
    }
    if (row.sha !== expectedSha) {
      throw new FleetGoogleInviteError(
        "runtime_sha_mismatch",
        `${serviceName} SHA does not match EXPECTED_RUNTIME_SHA.`,
      );
    }
    if (row.origin !== liveOrigin(service)) {
      throw new FleetGoogleInviteError(
        "runtime_origin_mismatch",
        `${serviceName} origin does not match shared dev.`,
      );
    }
    if (!revisionRe.test(row.revision)) {
      throw new FleetGoogleInviteError(
        "runtime_revision_invalid",
        `${serviceName} revision name is invalid.`,
      );
    }
  }
}

export async function recheckApiAndFleetRevisions(
  deployment: DeploymentChecker,
  before: RuntimeSnapshot,
  expectedSha: string,
): Promise<void> {
  const [apiRow, fleetRow] = await Promise.all([
    deployment.readRow("api"),
    deployment.readRow("fleet"),
  ]);
  for (const [service, row] of [
    ["api", apiRow],
    ["fleet", fleetRow],
  ] as const) {
    if (row.sha !== expectedSha || row.revision !== before[service].revision) {
      throw new FleetGoogleInviteError(
        "runtime_revision_changed",
        `${before[service].service} changed revision or SHA during execution.`,
      );
    }
  }
}

// ---------------------------------------------------------------------------
// Serving API SMTP allowlist check
// ---------------------------------------------------------------------------

export async function checkServingAllowlist(options: {
  revision: string;
  email: string;
  gcloudJson: GcloudDependencies["gcloudJson"];
  readSecret: GcloudDependencies["readSecret"];
}): Promise<{ secretVersion: string; recipientAllowlisted: true }> {
  const { revision, email, gcloudJson, readSecret } = options;
  if (!API_REVISION_RE.test(revision)) {
    throw new FleetGoogleInviteError(
      "allowlist_unreadable",
      "Unable to verify serving API SMTP recipient allowlist.",
    );
  }
  let secretVersion: string;
  let allowlistRaw: string;
  try {
    const revJson = asRecord(
      await gcloudJson(
        "run",
        "revisions",
        "describe",
        revision,
        `--region=${SHARED_DEV_REGION}`,
      ),
    );
    const revCreatedAt = asString(
      asRecord(revJson?.metadata)?.creationTimestamp,
    );
    const containers = asRecord(asRecord(revJson?.spec))?.containers;
    const firstContainer = Array.isArray(containers)
      ? asRecord(containers[0])
      : null;
    const envEntries = firstContainer?.env;
    const allowlistEnv = (Array.isArray(envEntries) ? envEntries : [])
      .map(asRecord)
      .find((entry) => entry?.name === "REMOTE_SMTP_RECIPIENT_ALLOWLIST");
    const secretKeyRef = asRecord(
      asRecord(allowlistEnv?.valueFrom)?.secretKeyRef,
    );
    const secretName = asString(secretKeyRef?.name);
    const secretKey = asString(secretKeyRef?.key);
    if (secretName !== ALLOWLIST_SECRET_NAME || !secretKey) {
      throw new FleetGoogleInviteError(
        "allowlist_unreadable",
        "Unable to verify serving API SMTP recipient allowlist.",
      );
    }
    const versionJson = asRecord(
      await gcloudJson(
        "secrets",
        "versions",
        "describe",
        secretKey,
        `--secret=${ALLOWLIST_SECRET_NAME}`,
      ),
    );
    if (versionJson?.state !== "ENABLED") {
      throw new FleetGoogleInviteError(
        "allowlist_unreadable",
        "Unable to verify serving API SMTP recipient allowlist.",
      );
    }
    const versionName = asString(versionJson.name) ?? "";
    const versionNumber = versionName.split("/").pop() ?? "";
    if (!/^\d+$/.test(versionNumber)) {
      throw new FleetGoogleInviteError(
        "allowlist_unreadable",
        "Unable to verify serving API SMTP recipient allowlist.",
      );
    }
    const revMs = parseTimestampMs(revCreatedAt);
    const verMs = parseTimestampMs(asString(versionJson.createTime));
    if (!Number.isFinite(revMs) || !Number.isFinite(verMs)) {
      throw new FleetGoogleInviteError(
        "allowlist_unreadable",
        "Unable to verify serving API SMTP recipient allowlist.",
      );
    }
    if (revMs <= verMs) {
      throw new FleetGoogleInviteError(
        "allowlist_newer_than_revision",
        "The serving API revision has not loaded the latest SMTP allowlist version.",
      );
    }
    allowlistRaw = await readSecret(ALLOWLIST_SECRET_NAME, versionNumber);
    secretVersion = versionNumber;
  } catch (error) {
    if (error instanceof FleetGoogleInviteError) throw error;
    throw new FleetGoogleInviteError(
      "allowlist_unreadable",
      "Unable to verify serving API SMTP recipient allowlist.",
    );
  }
  const entries = new Set(
    allowlistRaw
      .split(",")
      .map((item) => item.trim().toLowerCase())
      .filter(Boolean),
  );
  // Require exact full-address membership; a whole-domain entry does not qualify.
  if (!entries.has(email.toLowerCase())) {
    throw new FleetGoogleInviteError(
      "recipient_not_allowlisted",
      "Invitee email is not present in the serving API SMTP recipient allowlist.",
    );
  }
  return { secretVersion, recipientAllowlisted: true };
}

// ---------------------------------------------------------------------------
// Leak scanner
// ---------------------------------------------------------------------------

const STANDARD_UUID_RE =
  /(?<![A-Za-z0-9-])[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?![A-Za-z0-9-])/gi;

const EXTRA_LEAK_PATTERNS: readonly (readonly [string, RegExp])[] = [
  [
    "cookie_value",
    /\b(?:drts_session|drts_csrf|drts_oidc_state|drts_tenant_session)\s*=/i,
  ],
  ["cookie_value", /\b(?:set-cookie|cookie)\s*:/i],
  ["invite_url", /\/invite\?[^\s"']*token=/i],
  ["oauth_query", /[?&](?:code|state|id_token|access_token)=/i],
  ["google_token", /\b(?:ya29\.[A-Za-z0-9._-]+|1\/\/[A-Za-z0-9._-]{12,})/],
];

/** Returns unique leak kind names; never returns any matched value. */
export function findFleetInviteLeaks(
  text: string,
  forbiddenSecrets: readonly (string | undefined)[] = [],
): string[] {
  const kinds = new Set<string>();
  const baseLeaks = findEvidenceLeaks(text);
  for (const kind of baseLeaks) {
    if (kind === "recovery_code") {
      const withoutUuids = text.replace(STANDARD_UUID_RE, " ");
      if (findEvidenceLeaks(withoutUuids).includes("recovery_code")) {
        kinds.add(kind);
      }
      continue;
    }
    kinds.add(kind);
  }
  for (const [kind, pattern] of EXTRA_LEAK_PATTERNS) {
    if (pattern.test(text)) kinds.add(kind);
  }
  const lowerText = text.toLowerCase();
  for (const secret of forbiddenSecrets) {
    const trimmed = secret?.trim();
    if (!trimmed) continue;
    const candidates = [trimmed, encodeURIComponent(trimmed)];
    if (
      candidates.some((candidate) =>
        lowerText.includes(candidate.toLowerCase()),
      )
    ) {
      kinds.add("secret_literal");
    }
  }
  return [...kinds];
}

// ---------------------------------------------------------------------------
// Cloud Run request log sanitizer
// ---------------------------------------------------------------------------

export function buildCloudRunLogFilter(query: CloudRunLogQuery): string {
  let requestClause: string;
  if (query.serviceName === FLEET_SERVICE_NAME) {
    requestClause =
      'httpRequest.requestMethod="GET" AND httpRequest.requestUrl=~"^https://[^/]+(/|/api/auth/(login|callback|session))([?].*)?$"';
  } else if (query.serviceName === API_SERVICE_NAME) {
    requestClause =
      '(httpRequest.requestMethod="GET" OR httpRequest.requestMethod="POST") AND httpRequest.requestUrl=~"^https://[^/]+/api/auth/(partner/login|partner/invitation-login|partner/callback-session|session)([?].*)?$"';
  } else {
    throw new FleetGoogleInviteError(
      "cloud_run_logs_invalid_service",
      "Cloud Run log query service is not allowed.",
    );
  }
  return [
    'resource.type="cloud_run_revision"',
    `resource.labels.service_name="${query.serviceName}"`,
    `resource.labels.revision_name="${query.revision}"`,
    requestClause,
    `timestamp>="${query.startIso}"`,
    `timestamp<="${query.endIso}"`,
  ].join(" AND ");
}

const LATENCY_SECONDS_RE = /^(\d+(?:\.\d+)?)s$/;

export function sanitizeCloudRunRequestLogs(
  rawLogs: unknown,
  serviceName: string,
  revision: string,
): SanitizedRequestLog[] {
  if (!Array.isArray(rawLogs)) {
    throw new FleetGoogleInviteError(
      "cloud_run_logs_invalid",
      "Cloud Run request log readback returned an invalid payload.",
    );
  }
  if (rawLogs.length >= CLOUD_RUN_LOG_LIMIT) {
    throw new FleetGoogleInviteError(
      "cloud_run_logs_truncated",
      `Cloud Run request log query reached the ${CLOUD_RUN_LOG_LIMIT}-entry limit; narrow FLEET_GOOGLE_INVITE_SINCE and retry.`,
    );
  }
  const sanitized: SanitizedRequestLog[] = [];
  for (const entry of rawLogs) {
    const row = asRecord(entry);
    const resource = asRecord(row?.resource);
    const labels = asRecord(resource?.labels);
    const httpRequest = asRecord(row?.httpRequest);
    const insertId = asNonEmptyString(row?.insertId);
    const timestamp = asNonEmptyString(row?.timestamp);
    const method = asNonEmptyString(httpRequest?.requestMethod)?.toUpperCase();
    const requestUrl = asNonEmptyString(httpRequest?.requestUrl);
    const status = httpRequest?.status;
    if (
      !insertId ||
      !timestamp ||
      !Number.isFinite(Date.parse(timestamp)) ||
      !method ||
      !requestUrl ||
      typeof status !== "number" ||
      !Number.isInteger(status)
    ) {
      continue;
    }
    if (resource?.type !== "cloud_run_revision") continue;
    if (labels?.service_name !== serviceName) continue;
    if (labels?.revision_name !== revision) continue;
    if (
      labels.project_id !== undefined &&
      labels.project_id !== SHARED_DEV_PROJECT
    ) {
      continue;
    }
    if (
      labels.location !== undefined &&
      labels.location !== SHARED_DEV_REGION
    ) {
      continue;
    }
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(requestUrl);
    } catch {
      continue;
    }
    const rawLatency = asNonEmptyString(httpRequest?.latency);
    const latencyMatch = rawLatency ? LATENCY_SECONDS_RE.exec(rawLatency) : null;
    const latencyMs = latencyMatch
      ? Math.round(Number(latencyMatch[1]) * 1000)
      : undefined;
    sanitized.push({
      insertId,
      timestamp,
      service: serviceName,
      revision,
      method,
      pathname: parsedUrl.pathname,
      status,
      hasTokenQuery: parsedUrl.searchParams.has("token"),
      ...(latencyMs !== undefined && Number.isFinite(latencyMs)
        ? { latencyMs }
        : {}),
    });
  }
  return sanitized;
}

// ---------------------------------------------------------------------------
// API helpers
// ---------------------------------------------------------------------------

function verifySha(candidateSha: string | null, expectedSha: string): void {
  try {
    requireCandidateShaHeader(candidateSha, expectedSha);
  } catch {
    throw new FleetGoogleInviteError(
      "api_sha_mismatch",
      "API response did not match EXPECTED_RUNTIME_SHA.",
    );
  }
}

async function mintStepUpProof(
  api: LiveApi,
  expectedSha: string,
  method: "POST",
  pathname: string,
  reason: string,
  forbiddenSecrets: string[],
): Promise<string> {
  const res = await api.send({
    method: "POST",
    path: "/api/identity/step-up-proofs",
    headers: {},
    body: { method, path: pathname, reason },
  });
  verifySha(res.candidateSha, expectedSha);
  const body = asRecord(normalizeApiResponse(res.body));
  const reference = asNonEmptyString(asRecord(body?.data)?.stepUpReference);
  if (res.status !== 201 || !reference) {
    throw new FleetGoogleInviteError(
      "step_up_failed",
      `Unable to mint step-up proof (HTTP ${res.status}).`,
    );
  }
  forbiddenSecrets.push(reference);
  return reference;
}

function parseInvitation(raw: unknown): FleetStaffInvitationItem | null {
  const row = asRecord(raw);
  if (!row) return null;
  const invitationId = asNonEmptyString(row.invitationId);
  const membershipId = asNonEmptyString(row.membershipId);
  const fleetPartnerId = asNonEmptyString(row.fleetPartnerId);
  const entrySlug = asNonEmptyString(row.entrySlug);
  const email = asNonEmptyString(row.email)?.toLowerCase() ?? null;
  const roleCode = asNonEmptyString(row.roleCode);
  const deliveryStatus = asNonEmptyString(row.deliveryStatus);
  const expiresAt = asNonEmptyString(row.expiresAt);
  const createdAt = asNonEmptyString(row.createdAt);
  if (
    !invitationId ||
    !membershipId ||
    !fleetPartnerId ||
    !entrySlug ||
    !email ||
    !roleCode ||
    !deliveryStatus ||
    !expiresAt ||
    !createdAt
  ) {
    return null;
  }
  return {
    invitationId,
    membershipId,
    fleetPartnerId,
    entrySlug,
    email,
    roleCode,
    deliveryStatus,
    expiresAt,
    acceptedAt: asNonEmptyString(row.acceptedAt),
    revokedAt: asNonEmptyString(row.revokedAt),
    createdAt,
  };
}

function parseHumanRole(raw: unknown): FleetHumanRoleItem | null {
  const row = asRecord(raw);
  if (!row) return null;
  const entrySlug = asNonEmptyString(row.entrySlug);
  const principalId = asNonEmptyString(row.principalId);
  const membershipId = asNonEmptyString(row.membershipId);
  const roleCode = asNonEmptyString(row.roleCode);
  const status = asNonEmptyString(row.status);
  if (!entrySlug || !principalId || !membershipId || !roleCode || !status) {
    return null;
  }
  return {
    entrySlug,
    principalId,
    membershipId,
    roleCode,
    status,
    validTo: asNonEmptyString(row.validTo),
  };
}

function parseSessionSummary(raw: unknown): SessionSummaryItem | null {
  const row = asRecord(raw);
  if (!row) return null;
  const sessionId = asNonEmptyString(row.sessionId);
  const principalId = asNonEmptyString(row.principalId);
  const realm = asNonEmptyString(row.realm);
  const status = asNonEmptyString(row.status);
  if (!sessionId || !principalId || !realm || !status) {
    return null;
  }
  const authMethods = Array.isArray(row.authMethods)
    ? row.authMethods.filter((item): item is string => typeof item === "string")
    : [];
  const tokenVersion =
    typeof row.tokenVersion === "number" && Number.isFinite(row.tokenVersion)
      ? row.tokenVersion
      : null;
  return {
    sessionId,
    principalId,
    actorType: asNonEmptyString(row.actorType),
    actorId: asNonEmptyString(row.actorId),
    realm,
    partnerId: asNonEmptyString(row.partnerId),
    status,
    authTime: asNonEmptyString(row.authTime),
    authMethods,
    tokenVersion,
    createdAt: asNonEmptyString(row.createdAt),
    updatedAt: asNonEmptyString(row.updatedAt),
  };
}

function parseSecurityEvent(raw: unknown): SecurityEventItem | null {
  const row = asRecord(raw);
  if (!row) return null;
  const eventId = asNonEmptyString(row.eventId);
  const occurredAt = asNonEmptyString(row.occurredAt);
  const eventType = asNonEmptyString(row.eventType);
  const outcome = asNonEmptyString(row.outcome);
  const realm = asNonEmptyString(row.realm);
  if (!eventId || !occurredAt || !eventType || !outcome || !realm) {
    return null;
  }
  return {
    eventId,
    occurredAt,
    eventType,
    eventFamily: asNonEmptyString(row.eventFamily),
    outcome,
    reasonCode: asNonEmptyString(row.reasonCode),
    actorId: asNonEmptyString(row.actorId),
    actorType: asNonEmptyString(row.actorType),
    subjectIdHash: asNonEmptyString(row.subjectIdHash),
    realm,
    partnerId: asNonEmptyString(row.partnerId),
    targetId: asNonEmptyString(row.targetId),
    sessionId: asNonEmptyString(row.sessionId),
    tokenIdHash: asNonEmptyString(row.tokenIdHash),
    afterSummary: asRecord(row.afterSummary),
  };
}

async function listInvitations(
  api: LiveApi,
  expectedSha: string,
): Promise<FleetStaffInvitationItem[]> {
  const res = await api.send({
    method: "GET",
    path: `/api/admin/fleet-partners/${ALLOWED_FLEET_PARTNER_ID}/invitations?entrySlug=${ALLOWED_FLEET_ENTRY_SLUG}`,
    headers: {},
    body: undefined,
  });
  verifySha(res.candidateSha, expectedSha);
  if (res.status !== 200) {
    throw new FleetGoogleInviteError(
      "list_invitations_failed",
      `Failed to list Fleet invitations (HTTP ${res.status}).`,
    );
  }
  const data = asRecord(asRecord(normalizeApiResponse(res.body))?.data);
  const items = Array.isArray(data?.items) ? data.items : [];
  return items
    .map(parseInvitation)
    .filter((item): item is FleetStaffInvitationItem => item !== null);
}

async function listHumanRoles(
  api: LiveApi,
  expectedSha: string,
): Promise<FleetHumanRoleItem[]> {
  const res = await api.send({
    method: "GET",
    path: `/api/admin/fleet-partners/${ALLOWED_FLEET_PARTNER_ID}/human-roles?entrySlug=${ALLOWED_FLEET_ENTRY_SLUG}`,
    headers: {},
    body: undefined,
  });
  verifySha(res.candidateSha, expectedSha);
  if (res.status !== 200) {
    throw new FleetGoogleInviteError(
      "list_human_roles_failed",
      `Failed to list Fleet human roles (HTTP ${res.status}).`,
    );
  }
  const data = asRecord(asRecord(normalizeApiResponse(res.body))?.data);
  const items = Array.isArray(data?.items) ? data.items : [];
  return items
    .map(parseHumanRole)
    .filter((item): item is FleetHumanRoleItem => item !== null);
}

async function listPrincipalSessions(
  api: LiveApi,
  expectedSha: string,
  principalId: string,
): Promise<SessionSummaryItem[]> {
  const res = await api.send({
    method: "GET",
    path: `/api/identity/sessions?principalId=${encodeURIComponent(principalId)}&realm=partner&includeRevoked=true`,
    headers: {},
    body: undefined,
  });
  verifySha(res.candidateSha, expectedSha);
  if (res.status !== 200) {
    throw new FleetGoogleInviteError(
      "list_sessions_failed",
      `Failed to list principal sessions (HTTP ${res.status}).`,
    );
  }
  const rawData = asRecord(normalizeApiResponse(res.body))?.data;
  const items = Array.isArray(rawData)
    ? rawData
    : Array.isArray(asRecord(rawData)?.items)
      ? (asRecord(rawData)!.items as unknown[])
      : [];
  return items
    .map(parseSessionSummary)
    .filter((item): item is SessionSummaryItem => item !== null);
}

// Keep unreadable rows distinguishable from an empty result. In particular,
// dropping them could turn an inconclusive login history into a false "no".
type SecurityEventPage = (SecurityEventItem | null)[] | null;

async function listSecurityEvents(
  api: LiveApi,
  expectedSha: string,
  filters: Record<string, string>,
): Promise<SecurityEventPage> {
  const res = await api.send({
    method: "GET",
    path: `/api/security-events?${new URLSearchParams(filters)}`,
    headers: {},
    body: undefined,
  });
  verifySha(res.candidateSha, expectedSha);
  if (res.status !== 200) {
    throw new FleetGoogleInviteError(
      "list_security_events_failed",
      `Failed to list partner security events (HTTP ${res.status}).`,
    );
  }
  const data = asRecord(asRecord(normalizeApiResponse(res.body))?.data);
  return Array.isArray(data?.items) ? data.items.map(parseSecurityEvent) : null;
}

function makeBaseReceipt<A extends FleetGoogleInviteAction | "preflight">(
  action: A,
  expectedSha: string,
  before: RuntimeSnapshot,
  nowMs: () => number,
): BaseReceipt & { action: A } {
  return {
    schema: FLEET_GOOGLE_INVITE_SCHEMA,
    action,
    target: {
      project: SHARED_DEV_PROJECT,
      region: SHARED_DEV_REGION,
      fleetPartnerId: ALLOWED_FLEET_PARTNER_ID,
      fleetEntrySlug: ALLOWED_FLEET_ENTRY_SLUG,
      roleCode: FLEET_INVITE_ROLE_CODE,
    },
    expectedSha,
    apiRevision: before.api.revision,
    fleetRevision: before.fleet.revision,
    generatedAt: new Date(nowMs()).toISOString(),
  };
}

function isLiveInvitation(
  inv: FleetStaffInvitationItem,
  now: number,
): boolean {
  if (inv.acceptedAt !== null || inv.revokedAt !== null) return false;
  const expiresMs = Date.parse(inv.expiresAt);
  // Treat unparseable expiry defensively as still live.
  return !Number.isFinite(expiresMs) || expiresMs > now;
}

// ---------------------------------------------------------------------------
// Action 1: send
// ---------------------------------------------------------------------------

export async function runSendAction(options: {
  target: ValidatedTargetEnv;
  before: RuntimeSnapshot;
  api: LiveApi;
  deployment: DeploymentChecker;
  gcloudJson: GcloudDependencies["gcloudJson"];
  readSecret: GcloudDependencies["readSecret"];
  forbiddenSecrets: string[];
  nowMs?: () => number;
}): Promise<ActionResult<SendReceipt>> {
  const {
    target,
    before,
    api,
    deployment,
    gcloudJson,
    readSecret,
    forbiddenSecrets,
  } = options;
  const nowMs = options.nowMs ?? Date.now;
  verifyRuntimeSnapshot(before, target.expectedSha);
  await recheckApiAndFleetRevisions(deployment, before, target.expectedSha);

  const { secretVersion } = await checkServingAllowlist({
    revision: before.api.revision,
    email: target.inviteeEmail,
    gcloudJson,
    readSecret,
  });

  const [invitations, humanRoles] = await Promise.all([
    listInvitations(api, target.expectedSha),
    listHumanRoles(api, target.expectedSha),
  ]);
  const emailLower = target.inviteeEmail.toLowerCase();
  const matchingInvitations = invitations.filter(
    (inv) => inv.email.toLowerCase() === emailLower,
  );
  const now = nowMs();

  if (matchingInvitations.some((inv) => isLiveInvitation(inv, now))) {
    return {
      exitCode: 1,
      receipt: {
        ...makeBaseReceipt("send", target.expectedSha, before, nowMs),
        outcome: "blocked_precondition",
        reason: "existing_live_invitation",
        httpStatus: null,
        errorCode: null,
        postAttempts: 0,
        allowlistSecretVersion: secretVersion,
        invitationId: null,
        membershipId: null,
        principalId: null,
        deliveryStatus: null,
        deliveryOutcome: null,
        sentAt: null,
        expiresAt: null,
      },
    };
  }

  const ownedMembershipIds = new Set(
    matchingInvitations.map((inv) => inv.membershipId),
  );
  if (
    humanRoles.some(
      (role) =>
        ownedMembershipIds.has(role.membershipId) && role.status === "active",
    )
  ) {
    return {
      exitCode: 1,
      receipt: {
        ...makeBaseReceipt("send", target.expectedSha, before, nowMs),
        outcome: "blocked_precondition",
        reason: "existing_active_member",
        httpStatus: null,
        errorCode: null,
        postAttempts: 0,
        allowlistSecretVersion: secretVersion,
        invitationId: null,
        membershipId: null,
        principalId: null,
        deliveryStatus: null,
        deliveryOutcome: null,
        sentAt: null,
        expiresAt: null,
      },
    };
  }

  await recheckApiAndFleetRevisions(deployment, before, target.expectedSha);

  const invitePath = `/api/admin/fleet-partners/${ALLOWED_FLEET_PARTNER_ID}/invitations`;
  const stepUpReference = await mintStepUpProof(
    api,
    target.expectedSha,
    "POST",
    invitePath,
    "ENTRY-FLEET-OIDC-WIRE-AND-CANONICAL-SESSION-20261026-DEV-2 send single Fleet Google test invitation",
    forbiddenSecrets,
  );

  // Hard single-send guard: never retry the invitation POST.
  let postAttempts = 0;
  const sendOnce = () => {
    if (postAttempts >= 1) {
      throw new FleetGoogleInviteError(
        "duplicate_send_blocked",
        "Refusing to send more than one invitation request per execution.",
      );
    }
    postAttempts += 1;
    return api.send({
      method: "POST",
      path: invitePath,
      headers: { "x-drts-step-up-reference": stepUpReference },
      body: {
        entrySlug: ALLOWED_FLEET_ENTRY_SLUG,
        email: target.inviteeEmail,
        roleCode: FLEET_INVITE_ROLE_CODE,
      },
    });
  };

  const beforeInvitationIds = new Set(
    matchingInvitations.map((inv) => inv.invitationId),
  );
  const sendAttemptedAtMs = nowMs();

  const findCreatedInvitation = (
    items: readonly FleetStaffInvitationItem[],
  ): FleetStaffInvitationItem | null => {
    const created = items
      .filter((inv) => {
        if (inv.email.toLowerCase() !== emailLower) return false;
        if (beforeInvitationIds.has(inv.invitationId)) return false;
        const createdMs = Date.parse(inv.createdAt);
        return (
          Number.isFinite(createdMs) && createdMs >= sendAttemptedAtMs - 60_000
        );
      })
      .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
    return created[0] ?? null;
  };

  const readbackAfterPostOnce = async (): Promise<{
    items: FleetStaffInvitationItem[] | null;
    failed: boolean;
  }> => {
    try {
      const items = await listInvitations(api, target.expectedSha);
      return { items, failed: false };
    } catch {
      return { items: null, failed: true };
    }
  };

  let response: Awaited<ReturnType<LiveApi["send"]>>;
  try {
    response = await sendOnce();
  } catch {
    // Uncertain outcome: do NOT retry; read back invitations once.
    const rb = await readbackAfterPostOnce();
    const found = rb.items ? findCreatedInvitation(rb.items) : null;
    return {
      exitCode: 1,
      receipt: {
        ...makeBaseReceipt("send", target.expectedSha, before, nowMs),
        outcome: "uncertain_after_send",
        reason: rb.failed
          ? "send_request_error_readback_failed"
          : "send_request_error",
        httpStatus: null,
        errorCode: null,
        postAttempts,
        allowlistSecretVersion: secretVersion,
        invitationId: found?.invitationId ?? null,
        membershipId: found?.membershipId ?? null,
        principalId: null,
        deliveryStatus: found?.deliveryStatus ?? null,
        deliveryOutcome: null,
        sentAt: found?.createdAt ?? null,
        expiresAt: found?.expiresAt ?? null,
      },
    };
  }

  // Missing or mismatched SHA header on the POST response (e.g. proxy 504):
  // do NOT abort before reading back and recording the send receipt.
  if (response.candidateSha !== target.expectedSha) {
    const rb = await readbackAfterPostOnce();
    const found = rb.items ? findCreatedInvitation(rb.items) : null;
    return {
      exitCode: 1,
      receipt: {
        ...makeBaseReceipt("send", target.expectedSha, before, nowMs),
        outcome: "uncertain_after_send",
        reason: rb.failed
          ? "post_response_sha_mismatch_readback_failed"
          : "post_response_sha_mismatch",
        httpStatus: response.status,
        errorCode: null,
        postAttempts,
        allowlistSecretVersion: secretVersion,
        invitationId: found?.invitationId ?? null,
        membershipId: found?.membershipId ?? null,
        principalId: null,
        deliveryStatus: found?.deliveryStatus ?? null,
        deliveryOutcome: null,
        sentAt: found?.createdAt ?? null,
        expiresAt: found?.expiresAt ?? null,
      },
    };
  }

  const body = asRecord(normalizeApiResponse(response.body));

  if (response.status === 409) {
    const errorCode = isSafeCode(asRecord(body?.error)?.code);
    return {
      exitCode: 1,
      receipt: {
        ...makeBaseReceipt("send", target.expectedSha, before, nowMs),
        outcome: "blocked_precondition",
        reason:
          errorCode === "FLEET_STAFF_ALREADY_ACTIVE"
            ? "existing_active_member"
            : "invitation_conflict",
        httpStatus: 409,
        errorCode,
        postAttempts,
        allowlistSecretVersion: secretVersion,
        invitationId: null,
        membershipId: null,
        principalId: null,
        deliveryStatus: null,
        deliveryOutcome: null,
        sentAt: null,
        expiresAt: null,
      },
    };
  }

  if (response.status >= 400 && response.status < 500) {
    const errorCode = isSafeCode(asRecord(body?.error)?.code);
    return {
      exitCode: 1,
      receipt: {
        ...makeBaseReceipt("send", target.expectedSha, before, nowMs),
        outcome: "send_failed",
        reason: "invitation_request_rejected",
        httpStatus: response.status,
        errorCode,
        postAttempts,
        allowlistSecretVersion: secretVersion,
        invitationId: null,
        membershipId: null,
        principalId: null,
        deliveryStatus: null,
        deliveryOutcome: null,
        sentAt: null,
        expiresAt: null,
      },
    };
  }

  if (response.status !== 201) {
    const errorCode = isSafeCode(asRecord(body?.error)?.code);
    const rb = await readbackAfterPostOnce();
    const found = rb.items ? findCreatedInvitation(rb.items) : null;
    return {
      exitCode: 1,
      receipt: {
        ...makeBaseReceipt("send", target.expectedSha, before, nowMs),
        outcome: "uncertain_after_send",
        reason: rb.failed
          ? "invitation_request_failed_readback_failed"
          : "invitation_request_failed",
        httpStatus: response.status,
        errorCode,
        postAttempts,
        allowlistSecretVersion: secretVersion,
        invitationId: found?.invitationId ?? null,
        membershipId: found?.membershipId ?? null,
        principalId: null,
        deliveryStatus: found?.deliveryStatus ?? null,
        deliveryOutcome: null,
        sentAt: found?.createdAt ?? null,
        expiresAt: found?.expiresAt ?? null,
      },
    };
  }

  const data = asRecord(body?.data);
  const issuedInv = parseInvitation(data?.invitation);
  const issuedMember = asRecord(data?.member);
  const deliveryOutcome = asNonEmptyString(data?.deliveryOutcome);
  const principalId = asNonEmptyString(issuedMember?.principalId);
  const issuedMembershipId =
    issuedInv?.membershipId ?? asNonEmptyString(issuedMember?.membershipId);

  const rb = await readbackAfterPostOnce();
  if (rb.failed || !rb.items) {
    return {
      exitCode: 1,
      receipt: {
        ...makeBaseReceipt("send", target.expectedSha, before, nowMs),
        outcome: "uncertain_after_send",
        reason: "post_send_readback_failed",
        httpStatus: 201,
        errorCode: null,
        postAttempts,
        allowlistSecretVersion: secretVersion,
        invitationId: issuedInv?.invitationId ?? null,
        membershipId: issuedMembershipId ?? null,
        principalId,
        deliveryStatus: issuedInv?.deliveryStatus ?? null,
        deliveryOutcome,
        sentAt: issuedInv?.createdAt ?? null,
        expiresAt: issuedInv?.expiresAt ?? null,
      },
    };
  }

  const persisted =
    (issuedInv
      ? rb.items.find((inv) => inv.invitationId === issuedInv.invitationId)
      : findCreatedInvitation(rb.items)) ?? null;

  const deliveryStatus =
    persisted?.deliveryStatus ?? issuedInv?.deliveryStatus ?? null;
  const sentAt = persisted?.createdAt ?? issuedInv?.createdAt ?? null;
  const expiresAt = persisted?.expiresAt ?? issuedInv?.expiresAt ?? null;
  const invitationId =
    persisted?.invitationId ?? issuedInv?.invitationId ?? null;
  const membershipId = persisted?.membershipId ?? issuedMembershipId ?? null;

  const delivered =
    persisted !== null &&
    deliveryStatus === "delivered" &&
    deliveryOutcome === "sent";

  return {
    exitCode: delivered ? 0 : 1,
    receipt: {
      ...makeBaseReceipt("send", target.expectedSha, before, nowMs),
      outcome: delivered ? "sent" : "delivery_failed",
      reason: delivered ? null : "mail_not_delivered",
      httpStatus: 201,
      errorCode: null,
      postAttempts,
      allowlistSecretVersion: secretVersion,
      invitationId,
      membershipId,
      principalId,
      deliveryStatus,
      deliveryOutcome,
      sentAt,
      expiresAt,
    },
  };
}

// ---------------------------------------------------------------------------
// Action 2: readback
// ---------------------------------------------------------------------------

// SecurityEventsRepository.findMany caps each query at 500 newest rows.
const EVENT_LIMIT = 500;
const SUBJECT_HASH = /^sha256:[a-f0-9]{64}$/;
const DENIAL_REASONS = new Set([
  "EMAIL_NOT_VERIFIED",
  "PARTNER_ENTRY_NOT_FOUND",
  "PARTNER_ENTRY_MISMATCH",
  "IAM_MEMBERSHIP_NOT_ACTIVE",
  "IAM_MFA_REQUIRED",
  "OIDC_CLAIMS_MISSING",
  "FLEET_STAFF_INVITATION_INVALID",
]);

function subjectHash(event: SecurityEventItem): string | null {
  const hash = event.subjectIdHash;
  return hash && SUBJECT_HASH.test(hash) ? hash : null;
}

// A prior issuance is evidence of a login, not proof of the cause of a refusal.
// Look back before the invitation as well, but never count a later login.
function priorLogin(
  page: SecurityEventPage,
  realm: "tenant" | "agency",
  hash: string | null,
  deniedAt: number,
): PriorLogin {
  // "no" means no prior match in a readable, non-truncated event history.
  // An empty feed provides no evidence that this realm's history is visible.
  if (!page?.length || !hash) return "unknown";
  let complete = page.length < EVENT_LIMIT;
  for (const event of page) {
    if (
      !event ||
      event.realm !== realm ||
      event.eventFamily !== "auth" ||
      event.eventType !== `${realm}_oidc_session.issued` ||
      event.outcome !== "success" ||
      !subjectHash(event) ||
      !ISO_UTC_RE.test(event.occurredAt) ||
      !Number.isFinite(Date.parse(event.occurredAt))
    ) {
      complete = false;
      continue;
    }
    if (event.subjectIdHash === hash && Date.parse(event.occurredAt) < deniedAt) {
      return "yes";
    }
  }
  return complete ? "no" : "unknown";
}

// Cloud Run has no shared subject key with the audit events. Show the two
// timelines separately so concurrent attempts cannot be joined by guesswork.
function loginRequests(
  before: RuntimeSnapshot,
  fleetLogs: SanitizedRequestLog[],
  apiLogs: SanitizedRequestLog[],
  inWindow: (iso: string) => boolean,
): DenialReadback["requests"] {
  const requests: DenialReadback["requests"] = [];
  for (const log of [...fleetLogs, ...apiLogs]) {
    const { method, pathname, status } = log;
    if (
      !ISO_UTC_RE.test(log.timestamp) ||
      !inWindow(log.timestamp) ||
      !Number.isInteger(status) ||
      status < 100 ||
      status > 599
    ) continue;
    let login: LoginRoute | undefined;
    if (log.service === FLEET_SERVICE_NAME && log.revision === before.fleet.revision) {
      if (method !== "GET") continue;
      if (pathname === "/api/auth/login") {
        login = log.hasTokenQuery ? "invitation" : "ordinary";
      } else if (pathname !== "/api/auth/callback") continue;
    } else if (log.service === API_SERVICE_NAME && log.revision === before.api.revision) {
      if (method === "GET" && pathname === "/api/auth/partner/login") {
        login = "ordinary";
      } else if (method === "POST" && pathname === "/api/auth/partner/invitation-login") {
        login = "invitation";
      } else if (method !== "POST" || pathname !== "/api/auth/partner/callback-session") continue;
    } else continue;
    requests.push({
      timestamp: new Date(log.timestamp).toISOString(),
      method,
      pathname,
      status,
      ...(login ? { login } : {}),
    });
  }
  return requests.sort((a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp));
}

async function readDenials(
  api: LiveApi,
  expectedSha: string,
  inWindow: (iso: string) => boolean,
  requests: DenialReadback["requests"],
): Promise<DenialReadback> {
  // Denials are recorded before an actor is resolved. Do not constrain these
  // by principal or attribute every Fleet attempt to the configured invitee.
  const page = await listSecurityEvents(api, expectedSha, {
    partnerId: ALLOWED_FLEET_ENTRY_SLUG,
    eventFamily: "auth",
    outcome: "denied",
    limit: String(EVENT_LIMIT),
  }).catch(() => null);
  if (!page) return { status: "unavailable", events: [], requests };

  const denials = page
    .filter((event): event is SecurityEventItem =>
      event !== null &&
      event.realm === "partner" &&
      event.partnerId === ALLOWED_FLEET_ENTRY_SLUG &&
      event.eventFamily === "auth" &&
      event.outcome === "denied" &&
      (event.eventType === "fleet_staff_invitation.denied" ||
        event.eventType === "partner_oidc_session.denied") &&
      ISO_UTC_RE.test(event.occurredAt) &&
      inWindow(event.occurredAt),
    )
    .sort((a, b) => Date.parse(a.occurredAt) - Date.parse(b.occurredAt));

  const invalidInvitation = (event: SecurityEventItem) =>
    event.eventType === "fleet_staff_invitation.denied" &&
    event.reasonCode === "FLEET_STAFF_INVITATION_INVALID";
  const needsHistory = denials.some(
    (event) => invalidInvitation(event) && subjectHash(event),
  );
  const history = (realm: "tenant" | "agency") =>
    listSecurityEvents(api, expectedSha, {
      eventType: `${realm}_oidc_session.issued`,
      outcome: "success",
      limit: String(EVENT_LIMIT),
    }).catch(() => null);
  const [tenant, agency] = needsHistory
    ? await Promise.all([history("tenant"), history("agency")])
    : [null, null];

  // The hash is local to this comparison. Only a run-local ordinal may leave it.
  const accounts = new Map<string, string>();
  const events = denials.map((event): DenialReadback["events"][number] => {
    const hash = subjectHash(event);
    if (hash && !accounts.has(hash)) {
      const index = accounts.size;
      accounts.set(hash, index < 26 ? String.fromCharCode(65 + index) : `A${index + 1}`);
    }
    const at = Date.parse(event.occurredAt);
    return {
      occurredAt: new Date(at).toISOString(),
      eventType: event.eventType,
      reasonCode: event.reasonCode && DENIAL_REASONS.has(event.reasonCode) ? event.reasonCode : "unknown",
      login: event.eventType === "fleet_staff_invitation.denied" ? "invitation" : "ordinary",
      account: hash ? accounts.get(hash)! : "unknown",
      ...(invalidInvitation(event)
        ? { priorLogin: {
            tenant: priorLogin(tenant, "tenant", hash, at),
            agency: priorLogin(agency, "agency", hash, at),
          } }
        : {}),
    };
  });
  const partial = page.length >= EVENT_LIMIT || page.some(
    (event) => !event || !ISO_UTC_RE.test(event.occurredAt) || !Number.isFinite(Date.parse(event.occurredAt)),
  );
  return { status: partial ? "partial" : "ok", events, requests };
}

function isOrdinaryLoginIssuedEvent(event: SecurityEventItem): boolean {
  return (
    event.eventType === "partner_oidc_session.issued" &&
    event.outcome === "success" &&
    event.realm === "partner" &&
    event.partnerId === ALLOWED_FLEET_ENTRY_SLUG &&
    event.actorType === "partner_user" &&
    typeof event.afterSummary?.mfaVerified === "boolean" &&
    typeof event.afterSummary?.mfaPolicy === "string"
  );
}

function isInviteAcceptIssuedEvent(event: SecurityEventItem): boolean {
  return (
    event.eventType === "partner_oidc_session.issued" &&
    event.outcome === "success" &&
    event.realm === "partner" &&
    event.partnerId === ALLOWED_FLEET_ENTRY_SLUG &&
    event.actorType === "partner_user" &&
    event.afterSummary?.mfaVerified === undefined &&
    event.afterSummary?.mfaPolicy === undefined
  );
}

function closestByTimestamp<T>(
  items: readonly T[],
  getMs: (item: T) => number,
  targetMs: number,
  minDeltaMs: number,
  maxDeltaMs: number,
): T | null {
  let best: T | null = null;
  let bestAbs = Number.POSITIVE_INFINITY;
  for (const item of items) {
    const ms = getMs(item);
    if (!Number.isFinite(ms)) continue;
    const delta = ms - targetMs;
    if (delta < minDeltaMs || delta > maxDeltaMs) continue;
    const abs = Math.abs(delta);
    if (abs < bestAbs) {
      bestAbs = abs;
      best = item;
    }
  }
  return best;
}

export const COOKIE_ATTRIBUTE_EVIDENCE_NOTE =
  "Server request logs do not expose Set-Cookie attributes (HttpOnly, Secure, SameSite=Lax, Path=/) or drts_oidc_state deletion; verify via the same-revision Fleet BFF auth route implementation and its unit tests for reviewer adjudication.";

export async function runReadbackAction(options: {
  target: ValidatedTargetEnv;
  before: RuntimeSnapshot;
  api: LiveApi;
  deployment: DeploymentChecker;
  readCloudRunLogs: ReadCloudRunLogs;
  nowMs?: () => number;
}): Promise<ActionResult<ReadbackReceipt>> {
  const { target, before, api, deployment, readCloudRunLogs } = options;
  const nowMs = options.nowMs ?? Date.now;
  // Record strictly BEFORE any API call so the runner's own admin
  // GET /api/auth/session check can never be counted as user readback.
  const readbackStartedAt = new Date(nowMs()).toISOString();
  const readbackStartedMs = Date.parse(readbackStartedAt);

  verifyRuntimeSnapshot(before, target.expectedSha);
  await recheckApiAndFleetRevisions(deployment, before, target.expectedSha);

  const [invitations, humanRoles] = await Promise.all([
    listInvitations(api, target.expectedSha),
    listHumanRoles(api, target.expectedSha),
  ]);
  const emailLower = target.inviteeEmail.toLowerCase();
  const emailInvitations = invitations
    .filter((inv) => inv.email.toLowerCase() === emailLower)
    .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));

  if (target.membershipId) {
    const owned = emailInvitations.filter(
      (inv) => inv.membershipId === target.membershipId,
    );
    if (owned.length === 0) {
      throw new FleetGoogleInviteError(
        "membership_id_not_owned_by_invitee",
        "Requested membershipId does not belong to the configured invitee.",
      );
    }
  }

  const scopedInvitations = target.membershipId
    ? emailInvitations.filter((inv) => inv.membershipId === target.membershipId)
    : target.since
      ? emailInvitations.filter(
          (inv) => Date.parse(inv.createdAt) >= Date.parse(target.since!),
        )
      : emailInvitations;

  const targetInvitation = scopedInvitations[0] ?? null;

  const baseEmpty = (): ReadbackReceipt => ({
    ...makeBaseReceipt("readback", target.expectedSha, before, nowMs),
    outcome: "not_established",
    established: false,
    unmetReasons: [],
    windowStart: target.since,
    readbackStartedAt,
    denialReadback: null,
    invitation: null,
    invitationAccept: null,
    ordinaryGoogleLogin: null,
    sameRevisionCallbacks: {
      fleetLoginStart: null,
      apiLoginStart: null,
      fleetCallback: null,
      apiCallback: null,
    },
    sameRevisionPostLoginSessionReadback: {
      apiSessionReadback: null,
      fleetCorroboration: null,
    },
    cookieAttributeEvidenceNote: COOKIE_ATTRIBUTE_EVIDENCE_NOTE,
  });

  if (!targetInvitation) {
    const receipt = baseEmpty();
    receipt.unmetReasons = ["invitation_not_found"];
    return { exitCode: 1, receipt };
  }

  const member =
    humanRoles.find(
      (role) => role.membershipId === targetInvitation.membershipId,
    ) ?? null;
  const windowStart = target.since ?? targetInvitation.createdAt;
  const windowStartMs = Date.parse(windowStart);

  const receipt = baseEmpty();
  receipt.windowStart = windowStart;
  receipt.invitation = {
    invitationId: targetInvitation.invitationId,
    membershipId: targetInvitation.membershipId,
    principalId: member?.principalId ?? null,
    memberStatus: member?.status ?? null,
    deliveryStatus: targetInvitation.deliveryStatus,
    createdAt: targetInvitation.createdAt,
    expiresAt: targetInvitation.expiresAt,
    acceptedAt: targetInvitation.acceptedAt,
    revokedAt: targetInvitation.revokedAt,
  };

  if (!targetInvitation.acceptedAt) {
    receipt.unmetReasons.push("invitation_not_accepted");
  }
  const [events, sessions, fleetLogs, apiLogs] = await Promise.all([
    member
      ? listSecurityEvents(api, target.expectedSha, {
          partnerId: ALLOWED_FLEET_ENTRY_SLUG,
          actorId: member.principalId,
          limit: "200",
        })
      : null,
    member ? listPrincipalSessions(api, target.expectedSha, member.principalId) : [],
    readCloudRunLogs({
      serviceName: FLEET_SERVICE_NAME,
      revision: before.fleet.revision,
      startIso: windowStart,
      endIso: readbackStartedAt,
    }),
    readCloudRunLogs({
      serviceName: API_SERVICE_NAME,
      revision: before.api.revision,
      startIso: windowStart,
      endIso: readbackStartedAt,
    }),
  ]);
  if (
    fleetLogs.length >= CLOUD_RUN_LOG_LIMIT ||
    apiLogs.length >= CLOUD_RUN_LOG_LIMIT
  ) {
    throw new FleetGoogleInviteError(
      "cloud_run_logs_truncated",
      `Cloud Run request log query reached the ${CLOUD_RUN_LOG_LIMIT}-entry limit; narrow FLEET_GOOGLE_INVITE_SINCE and retry.`,
    );
  }

  const inWindow = (iso: string) => {
    const ms = Date.parse(iso);
    return Number.isFinite(ms) && ms >= windowStartMs && ms <= readbackStartedMs;
  };

  const partnerEvents = (events ?? []).filter(
    (ev): ev is SecurityEventItem =>
      ev !== null &&
      ev.realm === "partner" &&
      ev.partnerId === ALLOWED_FLEET_ENTRY_SLUG &&
      ev.actorId === member?.principalId &&
      ev.actorType === "partner_user" &&
      ev.outcome === "success" &&
      inWindow(ev.occurredAt),
  );

  const acceptEvent =
    partnerEvents
      .filter(
        (ev) =>
          ev.eventType === "fleet_staff_invitation.accepted" &&
          Boolean(ev.subjectIdHash),
      )
      .sort((a, b) => Date.parse(b.occurredAt) - Date.parse(a.occurredAt))[0] ??
    null;

  if (!targetInvitation.acceptedAt || !acceptEvent) {
    receipt.denialReadback = await readDenials(
      api,
      target.expectedSha,
      inWindow,
      loginRequests(before, fleetLogs, apiLogs, inWindow),
    );
  }
  if (!member) {
    receipt.unmetReasons.push("member_not_found");
    return { exitCode: 1, receipt };
  }
  if (!acceptEvent || !acceptEvent.subjectIdHash) {
    receipt.unmetReasons.push("invitation_accept_event_not_observed");
    return { exitCode: 1, receipt };
  }

  const acceptMs = Date.parse(acceptEvent.occurredAt);
  const inviteIssuedCandidates = partnerEvents.filter(isInviteAcceptIssuedEvent);
  const inviteIssuedEvent = closestByTimestamp(
    inviteIssuedCandidates,
    (ev) => Date.parse(ev.occurredAt),
    acceptMs,
    -5_000,
    30_000,
  );

  const partnerSessions = sessions.filter(
    (s) =>
      s.principalId === member.principalId &&
      s.realm === "partner" &&
      s.partnerId === ALLOWED_FLEET_PARTNER_ID &&
      s.actorType === "partner_user",
  );
  const inviteAcceptSession = closestByTimestamp(
    partnerSessions,
    (s) => Date.parse(s.createdAt ?? ""),
    acceptMs,
    -10_000,
    60_000,
  );

  receipt.invitationAccept = {
    eventId: acceptEvent.eventId,
    occurredAt: acceptEvent.occurredAt,
    issuedEventId: inviteIssuedEvent?.eventId ?? null,
    issuedAt: inviteIssuedEvent?.occurredAt ?? null,
    sessionId: inviteAcceptSession?.sessionId ?? null,
  };

  // Identify any invitation-accept callbacks so ordinary login callbacks must be distinct.
  const apiAcceptCallback = closestByTimestamp(
    apiLogs.filter(
      (log) =>
        log.method === "POST" &&
        log.pathname === "/api/auth/partner/callback-session" &&
        (log.status === 200 || log.status === 201),
    ),
    (log) => Date.parse(log.timestamp),
    acceptMs,
    -5_000,
    30_000,
  );
  const fleetAcceptCallback = closestByTimestamp(
    fleetLogs.filter(
      (log) =>
        log.method === "GET" &&
        log.pathname === "/api/auth/callback" &&
        log.status >= 300 &&
        log.status < 400,
    ),
    (log) => Date.parse(log.timestamp),
    acceptMs,
    -5_000,
    30_000,
  );

  const ordinaryCandidates = partnerEvents
    .filter(
      (ev) =>
        isOrdinaryLoginIssuedEvent(ev) &&
        Date.parse(ev.occurredAt) > acceptMs &&
        ev.subjectIdHash === acceptEvent.subjectIdHash &&
        ev.tokenIdHash !== null &&
        ev.tokenIdHash !== inviteIssuedEvent?.tokenIdHash,
    )
    .sort((a, b) => Date.parse(b.occurredAt) - Date.parse(a.occurredAt));

  if (ordinaryCandidates.length === 0) {
    receipt.unmetReasons.push("ordinary_google_login_not_observed");
    return { exitCode: 1, receipt };
  }

  interface CandidateEvaluation {
    event: SecurityEventItem;
    session: SessionSummaryItem | null;
    apiCallback: SanitizedRequestLog | null;
    fleetCallback: SanitizedRequestLog | null;
    apiLoginStart: SanitizedRequestLog | null;
    fleetLoginStart: SanitizedRequestLog | null;
    apiSessionReadback: SanitizedRequestLog | null;
    fleetCorroboration: SanitizedRequestLog | null;
    unmet: string[];
  }

  const evaluateCandidate = (ev: SecurityEventItem): CandidateEvaluation => {
    const evMs = Date.parse(ev.occurredAt);
    const unmet: string[] = [];

    const session = closestByTimestamp(
      partnerSessions.filter(
        (s) =>
          s.sessionId !== inviteAcceptSession?.sessionId &&
          s.createdAt !== null &&
          Date.parse(s.createdAt) >= acceptMs &&
          s.tokenVersion !== null &&
          s.authTime !== null,
      ),
      (s) => Date.parse(s.createdAt ?? ""),
      evMs,
      -10_000,
      60_000,
    );
    if (!session) unmet.push("ordinary_login_session_not_observed");

    const apiCallback = closestByTimestamp(
      apiLogs.filter(
        (log) =>
          log.method === "POST" &&
          log.pathname === "/api/auth/partner/callback-session" &&
          (log.status === 200 || log.status === 201) &&
          Date.parse(log.timestamp) > acceptMs &&
          log.insertId !== apiAcceptCallback?.insertId,
      ),
      (log) => Date.parse(log.timestamp),
      evMs,
      -5_000,
      30_000,
    );
    const fleetCallback = closestByTimestamp(
      fleetLogs.filter(
        (log) =>
          log.method === "GET" &&
          log.pathname === "/api/auth/callback" &&
          log.status >= 300 &&
          log.status < 400 &&
          Date.parse(log.timestamp) > acceptMs &&
          log.insertId !== fleetAcceptCallback?.insertId,
      ),
      (log) => Date.parse(log.timestamp),
      evMs,
      -5_000,
      30_000,
    );
    if (!apiCallback || !fleetCallback) {
      unmet.push("same_revision_callback_not_observed");
    }

    const fleetLoginStart =
      fleetLogs
        .filter(
          (log) =>
            log.method === "GET" &&
            log.pathname === "/api/auth/login" &&
            !log.hasTokenQuery &&
            log.status >= 300 &&
            log.status < 400 &&
            Date.parse(log.timestamp) > acceptMs &&
            Date.parse(log.timestamp) <= evMs,
        )
        .sort((a, b) => Date.parse(b.timestamp) - Date.parse(a.timestamp))[0] ??
      null;
    const apiLoginStart =
      apiLogs
        .filter(
          (log) =>
            log.method === "GET" &&
            log.pathname === "/api/auth/partner/login" &&
            log.status === 200 &&
            Date.parse(log.timestamp) > acceptMs &&
            Date.parse(log.timestamp) <= evMs,
        )
        .sort((a, b) => Date.parse(b.timestamp) - Date.parse(a.timestamp))[0] ??
      null;

    const fleetCallbackMs = fleetCallback
      ? Date.parse(fleetCallback.timestamp)
      : Number.NaN;
    const fleetCandidates = Number.isFinite(fleetCallbackMs)
      ? fleetLogs
          .filter(
            (log) =>
              log.method === "GET" &&
              (log.pathname === "/" || log.pathname === "/api/auth/session") &&
              log.status === 200 &&
              Date.parse(log.timestamp) >= fleetCallbackMs &&
              Date.parse(log.timestamp) < readbackStartedMs,
          )
          .sort((a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp))
      : [];
    const apiSessionCandidates = Number.isFinite(fleetCallbackMs)
      ? apiLogs
          .filter(
            (log) =>
              log.method === "GET" &&
              log.pathname === "/api/auth/session" &&
              log.status === 200 &&
              Date.parse(log.timestamp) >= fleetCallbackMs &&
              Date.parse(log.timestamp) >= evMs - 1_000 &&
              Date.parse(log.timestamp) < readbackStartedMs,
          )
          .sort((a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp))
      : [];

    let apiSessionReadback: SanitizedRequestLog | null = null;
    let fleetCorroboration: SanitizedRequestLog | null = null;
    for (const fleetReq of fleetCandidates) {
      const fleetMs = Date.parse(fleetReq.timestamp);
      const minApiMs = fleetMs - 500;
      const maxApiMs =
        fleetReq.latencyMs !== undefined
          ? fleetMs + fleetReq.latencyMs + 500
          : fleetMs + 10_000;
      const matchingApi = apiSessionCandidates.find((apiReq) => {
        const apiMs = Date.parse(apiReq.timestamp);
        return apiMs >= minApiMs && apiMs <= maxApiMs;
      });
      if (matchingApi) {
        fleetCorroboration = fleetReq;
        apiSessionReadback = matchingApi;
        break;
      }
    }
    if (!fleetCorroboration || !apiSessionReadback) {
      fleetCorroboration = fleetCandidates[0] ?? null;
      apiSessionReadback = null;
      unmet.push("post_login_session_readback_not_observed");
    }

    return {
      event: ev,
      session,
      apiCallback,
      fleetCallback,
      apiLoginStart,
      fleetLoginStart,
      apiSessionReadback,
      fleetCorroboration,
      unmet,
    };
  };

  const evaluations = ordinaryCandidates.map(evaluateCandidate);
  const chosen =
    evaluations.find((candidate) => candidate.unmet.length === 0) ??
    evaluations[0]!;

  receipt.ordinaryGoogleLogin = {
    eventId: chosen.event.eventId,
    occurredAt: chosen.event.occurredAt,
    mfaVerified: Boolean(chosen.event.afterSummary!.mfaVerified),
    mfaPolicy: String(chosen.event.afterSummary!.mfaPolicy),
    sessionId: chosen.session?.sessionId ?? null,
    sessionStatus: chosen.session?.status ?? null,
    sessionCreatedAt: chosen.session?.createdAt ?? null,
    sessionAuthTime: chosen.session?.authTime ?? null,
    sessionTokenVersion: chosen.session?.tokenVersion ?? null,
  };
  receipt.sameRevisionCallbacks = {
    fleetLoginStart: chosen.fleetLoginStart,
    apiLoginStart: chosen.apiLoginStart,
    fleetCallback: chosen.fleetCallback,
    apiCallback: chosen.apiCallback,
  };
  receipt.sameRevisionPostLoginSessionReadback = {
    apiSessionReadback: chosen.apiSessionReadback,
    fleetCorroboration: chosen.fleetCorroboration,
  };
  receipt.unmetReasons.push(...chosen.unmet);

  const established = receipt.unmetReasons.length === 0;
  receipt.established = established;
  receipt.outcome = established ? "established" : "not_established";
  return { exitCode: established ? 0 : 1, receipt };
}

// ---------------------------------------------------------------------------
// Action 3: deactivate
// ---------------------------------------------------------------------------

export async function runDeactivateAction(options: {
  target: ValidatedTargetEnv;
  before: RuntimeSnapshot;
  api: LiveApi;
  deployment: DeploymentChecker;
  forbiddenSecrets: string[];
  nowMs?: () => number;
}): Promise<ActionResult<DeactivateReceipt>> {
  const { target, before, api, deployment, forbiddenSecrets } = options;
  const nowMs = options.nowMs ?? Date.now;
  if (!target.membershipId) {
    throw new FleetGoogleInviteError(
      "missing_membership_id",
      "FLEET_GOOGLE_INVITE_MEMBERSHIP_ID is required for deactivate.",
    );
  }
  verifyRuntimeSnapshot(before, target.expectedSha);
  await recheckApiAndFleetRevisions(deployment, before, target.expectedSha);

  const [invitations, humanRoles] = await Promise.all([
    listInvitations(api, target.expectedSha),
    listHumanRoles(api, target.expectedSha),
  ]);
  const emailLower = target.inviteeEmail.toLowerCase();
  const matchingInvitations = invitations.filter(
    (inv) => inv.email.toLowerCase() === emailLower,
  );

  if (
    !matchingInvitations.some(
      (inv) => inv.membershipId === target.membershipId,
    )
  ) {
    throw new FleetGoogleInviteError(
      "membership_id_not_owned_by_invitee",
      "Requested membershipId does not belong to the configured invitee.",
    );
  }
  const targetMembershipId = target.membershipId;

  const member = humanRoles.find(
    (role) => role.membershipId === targetMembershipId,
  );
  if (!member) {
    throw new FleetGoogleInviteError(
      "member_not_found",
      "Target Fleet membership was not found in human roles.",
    );
  }

  const pendingInvitations = invitations.filter(
    (inv) =>
      inv.membershipId === targetMembershipId &&
      inv.acceptedAt === null &&
      inv.revokedAt === null,
  );

  const revokedInvitationIds: string[] = [];
  for (const inv of pendingInvitations) {
    const revokePath = `/api/admin/fleet-partners/${ALLOWED_FLEET_PARTNER_ID}/invitations/${inv.invitationId}/revoke`;
    const stepUp = await mintStepUpProof(
      api,
      target.expectedSha,
      "POST",
      revokePath,
      "ENTRY-FLEET-OIDC-WIRE-AND-CANONICAL-SESSION-20261026-DEV-2 revoke pending Fleet test invitation",
      forbiddenSecrets,
    );
    const res = await api.send({
      method: "POST",
      path: `${revokePath}?entrySlug=${ALLOWED_FLEET_ENTRY_SLUG}`,
      headers: { "x-drts-step-up-reference": stepUp },
      body: {},
    });
    verifySha(res.candidateSha, target.expectedSha);
    if (res.status === 200 || res.status === 201) {
      revokedInvitationIds.push(inv.invitationId);
    } else if (res.status !== 404) {
      throw new FleetGoogleInviteError(
        "revoke_invitation_failed",
        `Failed to revoke pending Fleet invitation (HTTP ${res.status}).`,
      );
    }
  }

  const sessionsBefore = await listPrincipalSessions(
    api,
    target.expectedSha,
    member.principalId,
  );
  const activeSessionsBefore = sessionsBefore.filter(
    (s) => s.status === "active",
  );

  let alreadyDisabled = true;
  if (
    member.status !== "disabled" ||
    activeSessionsBefore.length > 0 ||
    pendingInvitations.length > 0
  ) {
    alreadyDisabled = false;
    const deactivatePath = `/api/admin/fleet-partners/${ALLOWED_FLEET_PARTNER_ID}/members/${targetMembershipId}/deactivate`;
    const stepUp = await mintStepUpProof(
      api,
      target.expectedSha,
      "POST",
      deactivatePath,
      "ENTRY-FLEET-OIDC-WIRE-AND-CANONICAL-SESSION-20261026-DEV-2 deactivate Fleet test member",
      forbiddenSecrets,
    );
    const res = await api.send({
      method: "POST",
      path: `${deactivatePath}?entrySlug=${ALLOWED_FLEET_ENTRY_SLUG}`,
      headers: { "x-drts-step-up-reference": stepUp },
      body: {},
    });
    verifySha(res.candidateSha, target.expectedSha);
    const data = asRecord(asRecord(normalizeApiResponse(res.body))?.data);
    if (
      (res.status !== 200 && res.status !== 201) ||
      data?.status !== "disabled"
    ) {
      throw new FleetGoogleInviteError(
        "deactivate_member_failed",
        `Failed to deactivate Fleet test member (HTTP ${res.status}).`,
      );
    }
  }

  // Mandatory readback confirmation of all three invariants.
  const [rolesAfter, invitationsAfter, sessionsAfter] = await Promise.all([
    listHumanRoles(api, target.expectedSha),
    listInvitations(api, target.expectedSha),
    listPrincipalSessions(api, target.expectedSha, member.principalId),
  ]);
  const memberAfter = rolesAfter.find(
    (role) => role.membershipId === targetMembershipId,
  );
  const verifiedDisabled = memberAfter?.status === "disabled";
  const remainingPendingInvitations = invitationsAfter.filter(
    (inv) =>
      inv.membershipId === targetMembershipId &&
      inv.acceptedAt === null &&
      inv.revokedAt === null,
  ).length;
  const remainingActiveSessions = sessionsAfter.filter(
    (s) => s.status === "active",
  ).length;

  const ok =
    verifiedDisabled &&
    remainingPendingInvitations === 0 &&
    remainingActiveSessions === 0;

  return {
    exitCode: ok ? 0 : 1,
    receipt: {
      ...makeBaseReceipt("deactivate", target.expectedSha, before, nowMs),
      outcome: !ok
        ? "verification_failed"
        : alreadyDisabled
          ? "already_disabled"
          : "deactivated",
      alreadyDisabled,
      verifiedDisabled,
      membershipId: targetMembershipId,
      principalId: member.principalId,
      revokedInvitationIds,
      remainingPendingInvitations,
      remainingActiveSessions,
    },
  };
}
