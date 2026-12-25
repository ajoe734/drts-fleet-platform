/**
 * SR-LIVE-INVOICE-MAIL-20261007-DEV-2: prepares and restores the invoices, the
 * billing profile and the read-only account of the live invoice mail run.
 *
 * Only existing product APIs are used, and every failure is one fixed code:
 * response bodies, addresses and profile values never leave this file. The two
 * original states (billing profile, +approve account) are written to 0600
 * files in the runner's temporary folder before the first change, so the
 * workflow's always-run cleanup can restore them after a crash or a timeout.
 *
 * The +invite account belongs to SR-LIVE-MAIL-001. No function here accepts it.
 */
import { createHash, randomUUID } from "node:crypto";
import {
  existsSync,
  linkSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import {
  APPROVER_DISPLAY_NAME,
  APPROVER_ROLE_CODE,
  generateEphemeralPassword,
} from "../sr-live-mail-001/approval-profile";
import {
  realPollDeliveryReceipt,
  type MailRunnerConfig,
} from "../sr-live-mail-001/mail-acceptance-runner";
import { observeMailbox } from "../sr-live-mail-001/mailbox-observer";
import { normalizeApiResponse } from "../sr-live-map-001/wire-response";

export const VIEWER_ROLE_CODE = "tenant_viewer";
/** Reserved TLD: the deployed transport must refuse it before any provider. */
export const NON_ALLOWLISTED_RECIPIENT =
  "sr-live-invoice-mail-negative@reserved.invalid";
export const ARTIFACTS_DIR = join(".artifacts", "live-invoice-mail-acceptance");

const MAX_EXISTING_DOWNLOADS = 10;
const CLOSED_MONTHS = 12;
const ATTEMPTS = 3;

export class InvoiceFixtureError extends Error {
  readonly code: string;
  constructor(code: string) {
    super(`Invoice mail fixture failed; code=${code}.`);
    this.code = code;
  }
}

function check(condition: unknown, code: string): asserts condition {
  if (!condition) throw new InvoiceFixtureError(code);
}

/** Never forwards an upstream message: it may quote an address or a token. */
export function fixtureErrorCode(error: unknown): string {
  return error instanceof InvoiceFixtureError ? error.code : "unexpected_error";
}

export const sha256 = (value: string | Uint8Array): string =>
  createHash("sha256").update(value).digest("hex");

export interface FixtureApi {
  apiOrigin: string;
  candidateSha: string;
  tenantId: string;
  token: string;
}

interface ApiResult {
  status: number;

  data: any;
  errorCode: string | null;
}

async function send(
  api: Pick<FixtureApi, "apiOrigin" | "candidateSha">,
  path: string,
  init: RequestInit = {},
): Promise<Response> {
  let response: Response;
  try {
    response = await fetch(`${api.apiOrigin}${path}`, {
      ...init,
      redirect: "error",
      signal: AbortSignal.timeout(15_000),
    });
  } catch {
    throw new InvoiceFixtureError("api_unreachable");
  }
  check(
    response.headers.get("x-drts-candidate-sha") === api.candidateSha,
    "deployed_candidate_changed",
  );
  return response;
}

async function call(
  api: FixtureApi,
  path: string,
  init: { body?: unknown; stepUp?: string; token?: string | null } = {},
): Promise<ApiResult> {
  const token = init.token === undefined ? api.token : init.token;
  const response = await send(api, `/api/${path}`, {
    method: init.body === undefined ? "GET" : "POST",
    headers: {
      "content-type": "application/json",
      "x-tenant-id": api.tenantId,
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(init.stepUp ? { "x-drts-step-up-reference": init.stepUp } : {}),
    },
    ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
  });
  const envelope = (await response
    .json()
    .then(normalizeApiResponse)
    .catch(() => null)) as {
    data?: unknown;
    error?: { code?: unknown };
  } | null;
  return {
    status: response.status,
    data: response.ok ? (envelope?.data ?? null) : null,
    errorCode:
      typeof envelope?.error?.code === "string" ? envelope.error.code : null,
  };
}

/** A call that must succeed; `code` names the step for the operator. */
async function must(
  api: FixtureApi,
  path: string,
  code: string,
  init: Parameters<typeof call>[2] = {},
) {
  const { data } = await call(api, path, init);
  check(data && typeof data === "object", code);
  return data;
}

async function stepUpProof(api: FixtureApi, actionId: string): Promise<string> {
  const proof = await must(api, "identity/step-up-proofs", "step_up_refused", {
    body: { actionId },
  });
  check(
    proof.required === true &&
      proof.actionId === actionId &&
      typeof proof.stepUpReference === "string" &&
      proof.stepUpReference,
    "step_up_refused",
  );
  return proof.stepUpReference;
}

// ---------------------------------------------------------------- invoices

export type InvoiceScope = "primary" | "second_tenant";

export interface SelectedInvoice {
  tenantId: string;
  invoiceId: string;
  manifestHash: string;
  source: "existing" | "generated";
  /** Every invoice the API lists for this tenant, after selection. */
  tenantInvoiceIds: string[];
}

/** Reads the tenant's own list; one foreign row makes the list unusable. */

async function listInvoices(
  api: FixtureApi,
  scope: InvoiceScope,
): Promise<any[]> {
  const { items } = await must(
    api,
    "tenant/invoices",
    `${scope}_invoice_list_unavailable`,
  );
  check(Array.isArray(items), `${scope}_invoice_list_unavailable`);
  check(
    items.every(
      (item) =>
        item?.tenantId === api.tenantId &&
        typeof item.invoiceId === "string" &&
        item.invoiceId,
    ),
    `${scope}_invoice_list_not_tenant_scoped`,
  );
  return items;
}

export async function listTenantInvoiceIds(
  api: FixtureApi,
  scope: InvoiceScope = "primary",
): Promise<string[]> {
  return (await listInvoices(api, scope)).map((item) => item.invoiceId);
}

/** The enabled flag only covers the link; the bytes themselves may be gone. */
async function isDownloadable(
  api: FixtureApi,

  invoice: any,
): Promise<boolean> {
  const hash = invoice?.artifactDownloadMetadata?.manifestHash;
  if (
    invoice?.tenantId !== api.tenantId ||
    !["issued", "paid"].includes(invoice.status) ||
    !/^[0-9a-f]{64}$/.test(hash) ||
    typeof invoice.artifactUrl !== "string" ||
    !invoice.artifactUrl.startsWith(
      `/downloads/tenant-invoice/${invoice.invoiceId}?`,
    )
  )
    return false;
  const response = await send(api, `/api${invoice.artifactUrl}`);
  if (
    !response.ok ||
    response.headers.get("content-type")?.split(";")[0] !== "application/pdf"
  )
    return false;
  const bytes = new Uint8Array(await response.arrayBuffer());
  return bytes.length > 0 && sha256(bytes) === hash;
}

/** Newest first, in UTC; the current month is never closed. */
export function closedMonths(now: Date, count = CLOSED_MONTHS) {
  return Array.from({ length: count }, (_, index) => {
    const start = Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - index - 1);
    const next = Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - index);
    return {
      periodStart: new Date(start).toISOString(),
      periodEnd: new Date(next - 1).toISOString(),
    };
  });
}

/**
 * An existing downloadable invoice wins. Otherwise the product's own generate
 * API is asked for closed months only. A tenant without eligible trips ends
 * here with a fixed code; trips are never invented.
 */
export async function selectInvoice(
  api: FixtureApi,
  scope: InvoiceScope,
  now = new Date(),
): Promise<SelectedInvoice> {
  const selected = async (
    invoice: any,
    source: SelectedInvoice["source"],
  ): Promise<SelectedInvoice> => {
    const tenantInvoiceIds = await listTenantInvoiceIds(api, scope);
    check(
      tenantInvoiceIds.includes(invoice.invoiceId),
      `${scope}_invoice_not_listed`,
    );
    return {
      tenantId: api.tenantId,
      invoiceId: invoice.invoiceId,
      manifestHash: invoice.artifactDownloadMetadata.manifestHash,
      source,
      tenantInvoiceIds,
    };
  };

  const usable = (await listInvoices(api, scope)).filter((invoice) =>
    invoice.availableActions?.some(
      (action: any) =>
        action?.action === "download_artifact" && action.enabled === true,
    ),
  );
  for (const invoice of usable.slice(0, MAX_EXISTING_DOWNLOADS))
    if (await isDownloadable(api, invoice))
      return selected(invoice, "existing");

  let unusable = false;
  for (const period of closedMonths(now)) {
    const result = await call(api, "tenant/invoices/generate", {
      body: { tenantId: api.tenantId, ...period },
    });
    if (result.status === 400 && result.errorCode === "VALIDATION_ERROR")
      continue;
    check(result.data, `${scope}_invoice_generate_failed`);
    if (await isDownloadable(api, result.data))
      return selected(result.data, "generated");
    unusable = true;
  }
  throw new InvoiceFixtureError(
    unusable
      ? `${scope}_invoice_not_downloadable`
      : `${scope}_invoice_no_eligible_trips`,
  );
}

// ----------------------------------------------------- private state files

export type PrivateStateName = "billing-profile" | "approve-account";

/** Runner temporary folder only: it is never part of the uploaded artifact. */
export function privateStatePath(
  env: Record<string, string | undefined>,
  name: PrivateStateName,
): string {
  const root = env.RUNNER_TEMP ?? "";
  check(isAbsolute(root), "private_state_folder_missing");
  const fromWorkspace = relative(process.cwd(), resolve(root));
  check(
    fromWorkspace.startsWith("..") || isAbsolute(fromWorkspace),
    "private_state_folder_inside_workspace",
  );
  return join(root, "live-invoice-mail-private", `${name}.json`);
}

/**
 * Creates the file in one step and never replaces one. A second capture in the
 * same run would otherwise record the already changed value as the original.
 */
function savePrivateState(path: string, state: object, code: string): void {
  const partial = `${path}.${randomUUID()}`;
  try {
    mkdirSync(join(path, ".."), { recursive: true, mode: 0o700 });
    writeFileSync(partial, JSON.stringify(state), { flag: "wx", mode: 0o600 });
    linkSync(partial, path);
  } catch {
    throw new InvoiceFixtureError(code);
  } finally {
    rmSync(partial, { force: true });
  }
}

function readPrivateState<T extends { tenantId: string }>(
  path: string,
  tenantId: string,
  code: string,
): T {
  let state: T;
  try {
    state = JSON.parse(readFileSync(path, "utf8")) as T;
  } catch {
    throw new InvoiceFixtureError(code);
  }
  check(state?.tenantId === tenantId, code);
  return state;
}

const sleep = (ms: number) => new Promise<void>((done) => setTimeout(done, ms));

/** Runs a repeatable step again after a lost response or a short API fault. */
export async function retry<T>(
  step: () => Promise<T>,
  wait = sleep,
): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await step();
    } catch (error) {
      if (attempt >= ATTEMPTS) throw error;
      await wait(attempt * 2_000);
    }
  }
}

// --------------------------------------------------------- billing profile

const PROFILE_FIELDS = [
  "invoiceTitle",
  "taxId",
  "address",
  "contactName",
  "email",
] as const;
type BillingProfile = Record<(typeof PROFILE_FIELDS)[number], string | null>;

/** The API answers this instead of 404 while a tenant has no stored profile. */
const DEFAULT_PROFILE_UPDATED_AT = "2026-03-01T00:00:00Z";

interface BillingState {
  tenantId: string;
  profile: BillingProfile;
  storedBefore: boolean;
}

async function readBillingProfile(
  api: FixtureApi,
): Promise<{ profile: BillingProfile; storedBefore: boolean }> {
  const data = await must(
    api,
    "tenant/billing/profile",
    "billing_profile_unreadable",
  );
  check(data.tenantId === api.tenantId, "billing_profile_unreadable");
  const profile = Object.fromEntries(
    PROFILE_FIELDS.map((field) => [field, data[field] ?? null]),
  ) as BillingProfile;
  check(
    PROFILE_FIELDS.every(
      (field) => profile[field] === null || typeof profile[field] === "string",
    ),
    "billing_profile_unreadable",
  );
  return {
    profile,
    storedBefore: data.updatedAt !== DEFAULT_PROFILE_UPDATED_AT,
  };
}

const sameProfile = (left: BillingProfile, right: BillingProfile): boolean =>
  PROFILE_FIELDS.every((field) => left[field] === right[field]);

async function writeBillingProfile(
  api: FixtureApi,
  profile: BillingProfile,
): Promise<void> {
  const stepUp = await stepUpProof(api, "tenant:billing:profile:update");
  const body = Object.fromEntries(
    Object.entries(profile).filter(([, value]) => value !== null),
  );
  await must(api, "tenant/billing/profile", "billing_profile_update_failed", {
    body,
    stepUp,
  });
  check(
    sameProfile((await readBillingProfile(api)).profile, profile),
    "billing_profile_readback_mismatch",
  );
}

/**
 * Must succeed before any change. A value the update API could not write back
 * exactly, or one of this flow's own addresses (left by a run whose machine
 * died before cleanup), stops here: there is no original to restore.
 */
export async function captureBillingProfile(
  api: FixtureApi,
  statePath: string,
  approveRecipient: string,
): Promise<{ storedBefore: boolean }> {
  const { profile, storedBefore } = await readBillingProfile(api);
  check(
    profile.invoiceTitle?.trim() &&
      profile.email?.trim() &&
      [profile.taxId, profile.address, profile.contactName].every(
        (value) => value === null || (value && value === value.trim()),
      ),
    "billing_profile_not_restorable",
  );
  check(
    ![approveRecipient, NON_ALLOWLISTED_RECIPIENT].some(
      (address) => address.toLowerCase() === profile.email!.toLowerCase(),
    ),
    "billing_profile_left_by_interrupted_run",
  );
  const state: BillingState = { tenantId: api.tenantId, profile, storedBefore };
  savePrivateState(statePath, state, "billing_profile_original_not_saved");
  return { storedBefore };
}

/** Changes only the address, and only while the saved original is readable. */
export async function overrideBillingEmail(
  api: FixtureApi,
  statePath: string,
  email: string,
): Promise<void> {
  const { profile } = readPrivateState<BillingState>(
    statePath,
    api.tenantId,
    "billing_profile_original_unreadable",
  );
  await writeBillingProfile(api, { ...profile, email });
}

export interface RestoreResult {
  status: "not_changed" | "restored";
}

export async function restoreBillingProfile(
  api: FixtureApi,
  statePath: string,
  wait = sleep,
): Promise<RestoreResult & { storedBefore?: boolean }> {
  if (!existsSync(statePath)) return { status: "not_changed" };
  const { profile, storedBefore } = readPrivateState<BillingState>(
    statePath,
    api.tenantId,
    "billing_profile_original_unreadable",
  );
  // The API changes its memory before its database. After a failed write the
  // read alone may therefore look right, so only a successful write counts.
  let writing = false;
  await retry(async () => {
    writing ||= !sameProfile((await readBillingProfile(api)).profile, profile);
    if (writing) await writeBillingProfile(api, profile);
  }, wait);
  return { status: "restored", storedBefore };
}

// -------------------------------------------------------- read-only account

interface TenantUser {
  userId: string;
  tenantId: string;
  email: string;
  displayName: string;
  roleCode: string;
  status: string;
}

interface ApproveState {
  tenantId: string;
  email: string;
  /** null: the account did not exist and may or may not have been created. */
  userId: string | null;
}

function checkApproveAlias(email: string): void {
  check(/^[^@+\s]+\+approve@[^@\s]+$/.test(email), "approve_alias_invalid");
}

/** The only lookup here, so every later change is bound to the +approve row. */
async function findApproveAccount(
  api: FixtureApi,
  email: string,
  roles: string[],
): Promise<TenantUser | null> {
  checkApproveAlias(email);
  const { items } = await must(
    api,
    "tenant/users",
    "approve_directory_unavailable",
  );
  check(Array.isArray(items), "approve_directory_unavailable");
  const matches = (items as TenantUser[]).filter(
    (user) => user?.email?.toLowerCase() === email.toLowerCase(),
  );
  check(matches.length <= 1, "approve_account_ambiguous");
  const user = matches[0];
  if (!user) return null;
  check(
    user.tenantId === api.tenantId &&
      user.displayName === APPROVER_DISPLAY_NAME &&
      /^tenant_user_[a-f0-9-]{36}$/.test(user.userId),
    "approve_account_not_owned",
  );
  check(
    roles.includes(user.roleCode) &&
      ["active", "invited"].includes(user.status),
    "approve_account_unexpected_state",
  );
  return user;
}

async function updateRole(
  api: FixtureApi,
  userId: string,
  change: { roleCode: string; status?: string },
): Promise<void> {
  const stepUp = await stepUpProof(api, "tenant:users:role:update");
  const updated = await must(
    api,
    `tenant/users/${encodeURIComponent(userId)}/role`,
    "approve_role_update_failed",
    { body: change, stepUp },
  );
  check(
    updated.userId === userId &&
      updated.roleCode === change.roleCode &&
      (!change.status || updated.status === change.status),
    "approve_role_update_failed",
  );
}

export interface ViewerSession {
  token: string;
  userId: string;
  role: string;
  scopes: string[];
}

export interface ViewerDeps {
  mask: (value: string) => void;
  /** Called before any check, so a rejected session is still cleaned up. */
  onSessionIssued: (token: string) => void;
  observeMailbox?: typeof observeMailbox;
  pollReceipt?: typeof realPollDeliveryReceipt;
  wait?: (ms: number) => Promise<void>;
}

/**
 * Turns the +approve test account into a real tenant_viewer for this run: new
 * invitation, real mail, one-time password, password login.
 */
export async function provisionViewer(
  api: FixtureApi,
  statePath: string,
  email: string,
  deps: ViewerDeps,
): Promise<ViewerSession> {
  const existing = await findApproveAccount(api, email, [APPROVER_ROLE_CODE]);
  const state: ApproveState = {
    tenantId: api.tenantId,
    email,
    userId: existing?.userId ?? null,
  };
  savePrivateState(statePath, state, "approve_original_not_saved");

  let userId: string;
  let deliveryId: unknown;
  if (existing) {
    userId = existing.userId;
    await updateRole(api, userId, {
      roleCode: VIEWER_ROLE_CODE,
      status: "invited",
    });
    const invitation = await must(
      api,
      `tenant/users/${encodeURIComponent(userId)}/invitation/resend`,
      "viewer_invitation_failed",
      { body: {} },
    );
    deliveryId = invitation.deliveryId;
  } else {
    const created = await must(
      api,
      "tenant/users",
      "viewer_invitation_failed",
      {
        body: {
          email,
          displayName: APPROVER_DISPLAY_NAME,
          roleCode: VIEWER_ROLE_CODE,
        },
        stepUp: await stepUpProof(api, "tenant:users:create"),
      },
    );
    userId = created.userId;
    deliveryId = created.invitation?.deliveryId;
  }
  check(
    typeof userId === "string" &&
      userId &&
      typeof deliveryId === "string" &&
      deliveryId,
    "viewer_invitation_failed",
  );

  // Only the fields these two SR-LIVE-MAIL-001 helpers read are meaningful.
  const mailConfig = {
    apiOrigin: api.apiOrigin,
    candidateSha: api.candidateSha,
    tenantId: api.tenantId,
    roleSessionToken: api.token,
    pollTimeoutMs: 60_000,
    pollIntervalMs: 3_000,
  } as MailRunnerConfig;
  const receipt = await (deps.pollReceipt ?? realPollDeliveryReceipt)(
    mailConfig,
    deliveryId,
  ).catch(() => null);
  check(
    receipt?.status === "sent" && receipt.lastOutcome === "sent",
    "viewer_invitation_not_sent",
  );

  const password = generateEphemeralPassword();
  deps.mask(password);
  const accepted = await (deps.observeMailbox ?? observeMailbox)(
    mailConfig,
    deliveryId,
    {
      flow: "approve",
      subject: "You're invited to join your DRTS tenant workspace",
      required_text: [
        "You have been invited to join a DRTS tenant workspace.",
        "This invitation expires at",
      ],
      acceptance: "accepted",
      user_id: userId,
      acceptance_password: password,
    },
  ).catch(() => null);
  check(accepted?.acceptance === "accepted", "viewer_invitation_not_accepted");

  // Asked again after a lost response: only a returned token names the
  // principal whose sessions cleanup has to verify.
  const login = await retry(
    () =>
      must(api, "auth/tenant/password-login", "viewer_login_failed", {
        body: { email, password, tenantId: api.tenantId },
        token: null,
      }),
    deps.wait,
  );
  const token = login.accessToken;
  check(
    typeof token === "string" && token && !/\s/.test(token),
    "viewer_login_failed",
  );
  deps.mask(token);
  deps.onSessionIssued(token);

  const session = await must(api, "auth/session", "viewer_session_invalid", {
    token,
  });
  const identity = session.identity;
  check(
    session.active === true &&
      identity?.realm === "tenant" &&
      identity.tenantId === api.tenantId &&
      identity.actorId === userId &&
      Array.isArray(identity.roles) &&
      identity.roles.length === 1 &&
      identity.roles[0] === VIEWER_ROLE_CODE &&
      Array.isArray(identity.scopes) &&
      identity.scopes.includes("tenant:billing:read") &&
      !identity.scopes.includes("tenant:billing:write"),
    "viewer_session_invalid",
  );
  return {
    token,
    userId,
    role: identity.roles[0],
    scopes: identity.scopes,
  };
}

/** Claims are only read here; the API already verified the token it issued. */
export function tokenClaims(token: string): Record<string, unknown> {
  try {
    const claims: unknown = JSON.parse(
      Buffer.from(token.split(".")[1] ?? "", "base64url").toString("utf8"),
    );
    return claims && typeof claims === "object"
      ? (claims as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

/**
 * The role comes back first: that also makes a pending viewer invitation
 * unusable and lets the product revoke every session of the account.
 *
 * The session inventory names a principal, which cannot be derived from the
 * user id, so it is read from this run's viewer token. Without a token there
 * was no login to verify and `activeSessions` stays null.
 */
export async function restoreApproveAccount(
  api: FixtureApi,
  statePath: string,
  viewerToken?: string,
  wait = sleep,
): Promise<RestoreResult & { role?: string; activeSessions?: number | null }> {
  if (!existsSync(statePath)) return { status: "not_changed" };
  const state = readPrivateState<ApproveState>(
    statePath,
    api.tenantId,
    "approve_original_unreadable",
  );
  const roles = [VIEWER_ROLE_CODE, APPROVER_ROLE_CODE];
  return retry(async () => {
    let user = await findApproveAccount(api, state.email, roles);
    if (!user) {
      // The create request never reached the API, so there is nothing to undo.
      check(state.userId === null, "approve_account_missing");
      return { status: "not_changed" as const };
    }
    const userId = user.userId;
    check(
      state.userId === null || state.userId === userId,
      "approve_account_replaced",
    );
    if (user.roleCode !== APPROVER_ROLE_CODE) {
      await updateRole(api, userId, { roleCode: APPROVER_ROLE_CODE });
      user = await findApproveAccount(api, state.email, roles);
    }
    check(
      user?.userId === userId && user.roleCode === APPROVER_ROLE_CODE,
      "approve_role_not_restored",
    );
    return {
      status: "restored" as const,
      role: user.roleCode,
      activeSessions: viewerToken
        ? await revokeViewerSessions(api, userId, viewerToken)
        : null,
    };
  }, wait);
}

async function revokeViewerSessions(
  api: FixtureApi,
  userId: string,
  viewerToken: string,
): Promise<number> {
  const { sub, principalId } = tokenClaims(viewerToken);
  check(sub === userId && principalId, "approve_sessions_unreadable");
  const active = async (): Promise<string[]> => {
    const { items } = await must(
      api,
      "tenant/sessions",
      "approve_sessions_unreadable",
    );
    check(Array.isArray(items), "approve_sessions_unreadable");
    const own = items.filter((session) => session?.principalId === principalId);
    // Revoked sessions stay listed. An inventory without this run's login
    // would prove nothing about it.
    check(own.length > 0, "approve_sessions_unreadable");
    return own
      .filter((session) => session.status === "active")
      .map((session) => session.sessionId);
  };
  for (const sessionId of await active())
    await must(
      api,
      `tenant/sessions/${encodeURIComponent(sessionId)}/revoke`,
      "approve_session_revoke_failed",
      { body: { reason: "sr_live_invoice_mail_cleanup" } },
    );
  const remaining = await active();
  check(remaining.length === 0, "approve_sessions_still_active");
  return remaining.length;
}
