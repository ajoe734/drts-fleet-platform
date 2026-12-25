/**
 * SR-LIVE-INVOICE-MAIL-20261007: prepares everything the live invoice mail run
 * needs, in this order: primary tenant_admin session, authorized recipient,
 * primary invoice, second tenant session and invoice, read-only account.
 *
 * Session minting, target validation and alias derivation are imported from
 * SR-LIVE-MAIL-001. The primary tenant and the API origin come from that
 * card's variables; the authorization to send invoice mail does not.
 *
 * The +invite account belongs to SR-LIVE-MAIL-001. No function here accepts it.
 *
 * Nothing here contacts a network when imported: `main()` is the only place
 * real gcloud and Google calls are wired in.
 */
import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  APPROVER_DISPLAY_NAME,
  APPROVER_ROLE_CODE,
  generateEphemeralPassword,
} from "../sr-live-mail-001/approval-profile";
import { googleAssertionSource } from "../sr-live-mail-001/fresh-assertion";
import {
  realPollDeliveryReceipt,
  type MailRunnerConfig,
} from "../sr-live-mail-001/mail-acceptance-runner";
import { observeMailbox } from "../sr-live-mail-001/mailbox-observer";
import { verifyDeployedCandidate } from "../sr-live-mail-001/preflight";
import {
  AssertionReplayError,
  deriveAliasRecipient,
  mintTenantAdminSession,
  validateMailSessionInputs,
  type MailSessionConfig,
} from "../sr-live-mail-001/session-bootstrap";
import {
  ARTIFACTS_DIR,
  InvoiceFixtureError,
  SESSION_KEYS,
  asMailEnv,
  check,
  missingSecondTenantInputs,
  must,
  portalOrigin,
  privateStatePath,
  readPrivateState,
  retry,
  savePrivateState,
  selectInvoice,
  sha256,
  sleep,
  stepUpProof,
  type FixtureApi,
  type InvoiceMailEnv,
  type RestoreResult,
  type SelectedInvoice,
} from "./invoice-fixture";

/** `code` is always one of this directory's fixed strings, never upstream text. */
export class InvoiceBootstrapError extends Error {
  readonly stage: string;
  readonly code: string;
  constructor(stage: string, error: unknown) {
    const code =
      error instanceof InvoiceFixtureError ? error.code : "stage_failed";
    super(
      `Invoice mail bootstrap failed; stage=${stage}; code=${code}; details omitted.`,
    );
    this.stage = stage;
    this.code = code;
  }
}

export const validateInvoiceMailInputs = (
  env: InvoiceMailEnv,
): MailSessionConfig => validateMailSessionInputs(asMailEnv(env));

export interface AssertionSource {
  next(): Promise<string>;
}

/** Recorded as issued; an unreadable token has no claims and fails the gate. */
export function observedSession(exportKey: string, token: string) {
  const claims = tokenClaims(token);
  return {
    exportKey,
    observed_roles: claims.roles ?? null,
    observed_scopes: claims.scopes ?? null,
    observed_actor_id: claims.sub ?? null,
    observed_tenant_id: claims.tenantId ?? null,
  };
}

export async function mintAdminSession(
  config: MailSessionConfig,
  assertions: AssertionSource,
  mask: (value: string) => void,
  onSessionIssued: (token: string) => void,
  onStage: (stage: string) => void = () => {},
): Promise<string> {
  for (let attempt = 1; ; attempt++) {
    onStage("assertion-mint");
    const assertion = await assertions.next();
    try {
      const { sessionToken } = await mintTenantAdminSession(config, {
        fetch,
        mask,
        readGoogleIdToken: () => assertion,
        onSessionIssued,
        onStage,
      });
      return sessionToken;
    } catch (error) {
      if (!(error instanceof AssertionReplayError) || attempt >= 3) throw error;
    }
  }
}

// -------------------------------------------------------- read-only account

export const VIEWER_ROLE_CODE = "tenant_viewer";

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

// --------------------------------------------------------------- bootstrap

export interface InvoiceBootstrapDeps {
  mask: (value: string) => void;
  appendEnvironment: (path: string, value: string) => void;
  readMailbox: (config: MailSessionConfig) => string;
  assertions: (config: MailSessionConfig) => AssertionSource;
  observeMailbox?: ViewerDeps["observeMailbox"];
  pollReceipt?: ViewerDeps["pollReceipt"];
  wait?: ViewerDeps["wait"];
  now?: Date;
}

const publicSelection = (invoice: SelectedInvoice) => ({
  tenant_id: invoice.tenantId,
  invoice_id: invoice.invoiceId,
  manifest_hash: invoice.manifestHash,
  source: invoice.source,
  tenant_invoice_ids: invoice.tenantInvoiceIds,
});

export async function bootstrapInvoiceMail(
  env: InvoiceMailEnv,
  deps: InvoiceBootstrapDeps,
  preflightOnly = false,
): Promise<void> {
  let stage = "input-validation";
  const evidence = {
    runId: env.GITHUB_RUN_ID,
    candidateSha: env.DRTS_CANDIDATE_SHA,
    completed: false,
    failure: null as { stage: string; code: string } | null,
    missing_inputs: [] as string[],
    issued_sessions: [] as ReturnType<typeof observedSession>[],
    recipient_sha256: null as string | null,
    primary_invoice: null as ReturnType<typeof publicSelection> | null,
    second_tenant_invoice: null as ReturnType<typeof publicSelection> | null,
    viewer: null as { user_id: string; role: string; scopes: string[] } | null,
  };
  let writeEvidence = () => {};
  try {
    const config = validateInvoiceMailInputs(env);
    portalOrigin(env);
    if (env.GITHUB_ACTIONS !== "true")
      throw new Error("Hosted runner required");
    stage = "candidate-preflight";
    await verifyDeployedCandidate(config.apiOrigin, config.candidateSha);
    if (preflightOnly) return;

    stage = "environment-path";
    const envPath = env.GITHUB_ENV;
    if (!envPath) throw new Error("GITHUB_ENV is required");
    const approveState = privateStatePath(env, "approve-account");
    mkdirSync(ARTIFACTS_DIR, { recursive: true });
    writeEvidence = () =>
      writeFileSync(
        join(ARTIFACTS_DIR, "evidence-bootstrap.json"),
        JSON.stringify(evidence, null, 2),
      );
    const exportValue = (name: string, value: string) =>
      deps.appendEnvironment(envPath, `${name}=${value}\n`);
    // Exported before any later check, so cleanup always knows the token.
    const recordSession = (exportKey: string) => (token: string) => {
      exportValue(exportKey, token);
      evidence.issued_sessions.push(observedSession(exportKey, token));
      writeEvidence();
    };
    evidence.missing_inputs = missingSecondTenantInputs(env, config.tenantId);
    writeEvidence();

    stage = "assertion-configuration";
    const assertions = deps.assertions(config);
    const admin = async (
      name: string,
      target: MailSessionConfig,
      exportKey: string,
    ): Promise<FixtureApi> => ({
      apiOrigin: target.apiOrigin,
      candidateSha: target.candidateSha,
      tenantId: target.tenantId,
      token: await mintAdminSession(
        target,
        assertions,
        deps.mask,
        recordSession(exportKey),
        (step) => (stage = `${name}/${step}`),
      ),
    });

    const primary = await admin(
      "primary-session",
      config,
      SESSION_KEYS.primary,
    );

    stage = "recipient";
    const mailbox = deps.readMailbox(config).trim();
    deps.mask(mailbox);
    const recipient = deriveAliasRecipient(mailbox, "approve");
    deps.mask(recipient);
    const allowlist = (env.DRTS_LIVE_INVOICE_MAIL_EFFECTIVE_ALLOWLIST ?? "")
      .split(",")
      .map((entry) => entry.trim().toLowerCase());
    const address = recipient.toLowerCase();
    if (
      !allowlist.some(
        (entry) => entry === address || entry === address.split("@")[1],
      )
    )
      throw new InvoiceFixtureError("recipient_not_allowlisted");
    exportValue("DRTS_LIVE_INVOICE_MAIL_AUTHORIZED_RECIPIENT", recipient);
    evidence.recipient_sha256 = sha256(recipient);
    writeEvidence();

    stage = "primary-invoice";
    const primaryInvoice = await selectInvoice(primary, "primary", deps.now);
    evidence.primary_invoice = publicSelection(primaryInvoice);
    exportValue("DRTS_LIVE_INVOICE_MAIL_INVOICE_ID", primaryInvoice.invoiceId);
    writeEvidence();

    if (evidence.missing_inputs.length === 0) {
      const second = await admin(
        "second-tenant-session",
        {
          ...config,
          tenantId: env.DRTS_LIVE_INVOICE_MAIL_SECOND_TENANT_ID!.trim(),
          actorId: env.DRTS_LIVE_INVOICE_MAIL_SECOND_TENANT_ACTOR_ID!.trim(),
        },
        SESSION_KEYS.secondTenant,
      );
      stage = "second-tenant-invoice";
      const secondInvoice = await selectInvoice(
        second,
        "second_tenant",
        deps.now,
      );
      evidence.second_tenant_invoice = publicSelection(secondInvoice);
      exportValue(
        "DRTS_LIVE_INVOICE_MAIL_SECOND_TENANT_INVOICE_ID",
        secondInvoice.invoiceId,
      );
      writeEvidence();
    }

    // Last: it is the first change this run makes to a shared account.
    stage = "read-only-account";
    const viewer = await provisionViewer(primary, approveState, recipient, {
      mask: deps.mask,
      onSessionIssued: recordSession(SESSION_KEYS.readOnly),
      ...(deps.observeMailbox ? { observeMailbox: deps.observeMailbox } : {}),
      ...(deps.pollReceipt ? { pollReceipt: deps.pollReceipt } : {}),
      ...(deps.wait ? { wait: deps.wait } : {}),
    });
    evidence.viewer = {
      user_id: viewer.userId,
      role: viewer.role,
      scopes: viewer.scopes,
    };
    evidence.completed = true;
    writeEvidence();
  } catch (error) {
    const failure = new InvoiceBootstrapError(stage, error);
    evidence.failure = { stage: failure.stage, code: failure.code };
    writeEvidence();
    throw failure;
  }
}

export const maskInActionsLog = (value: string): void =>
  console.log(
    `::add-mask::${value.replace(/%/g, "%25").replace(/\r/g, "%0D").replace(/\n/g, "%0A")}`,
  );

/** Shared with cleanup, which needs a session of its own after a long run. */
export const hostedAssertions = (
  env: InvoiceMailEnv,
  config: MailSessionConfig,
): AssertionSource =>
  googleAssertionSource(
    config.apiOrigin,
    env.DRTS_LIVE_INVOICE_MAIL_WIF_SERVICE_ACCOUNT ?? "",
    env.DRTS_LIVE_INVOICE_MAIL_WIF_FEDERATED_TOKEN ?? "",
    maskInActionsLog,
  );

async function main(): Promise<void> {
  const preflightOnly = process.argv.includes("--preflight");
  await bootstrapInvoiceMail(
    process.env,
    {
      mask: maskInActionsLog,
      appendEnvironment: appendFileSync,
      assertions: (config) => hostedAssertions(process.env, config),
      readMailbox: (config) =>
        execFileSync(
          "gcloud",
          [
            "secrets",
            "versions",
            "access",
            "latest",
            "--secret=drts-dev-smtp-username",
            `--project=${config.gcpProjectId}`,
          ],
          { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
        ),
    },
    preflightOnly,
  );
  console.log(
    preflightOnly
      ? "Invoice mail bootstrap: authorization and deployed SHA verified."
      : "Invoice mail bootstrap: sessions, invoices and read-only account are ready.",
  );
}

if (
  process.argv[1] !== undefined &&
  resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))
)
  main().catch((error: unknown) => {
    console.error(
      error instanceof InvoiceBootstrapError
        ? error.message
        : "Invoice mail bootstrap failed; stage=entrypoint; details omitted.",
    );
    process.exitCode = 1;
  });
