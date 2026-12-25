/**
 * Lends one command a read-only session of a second shared-dev tenant, so that
 * SR-LIVE-DOC-001 can check that another tenant's documents are refused.
 *
 *   run -- <program> [args]   invite, sign in, run the program, close the account
 *   cleanup                   close the account a killed `run` left behind
 *
 * The program gets the session as SR_LIVE_DOC_LIVE_SESSION_COOKIE_CROSS_TENANT.
 * It is passed in the environment of that one process only, so the token is in
 * no file, no step output and no log, and it cannot outlive the check: the
 * session is revoked and the member suspended however the program ends.
 *
 * Shared dev is reached through the parts of shared-dev-password-journey-live.ts.
 * That journey reads the same mailbox, so the two must not run at the same time.
 * How to call this, and what is still unproven, is in
 * docs/04-uat/evidence/shared-dev-second-tenant-session-20261225.md.
 */
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import type { EventEmitter } from "node:events";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

import { isAuthorizedRecipient } from "../agency-portal-business/shared-dev-password-journey";
import {
  LiveJourneyError,
  MailboxHelperError,
  askMailboxHelper,
  createDeploymentReader,
  createLiveApi,
  createLiveMailbox,
  liveOrigin,
  type AskMailbox,
  type DescribeService,
  type LiveEnv,
} from "../agency-portal-business/shared-dev-password-journey-live";
import {
  extractInvitationLink,
  redactStringSecrets,
} from "../agency-portal-business/totp-authenticator-fixture";

const PROJECT = "drts-dev-devcc-20260825";
const REGION = "us-central1";
const EVIDENCE_DIR = ".artifacts/shared-dev-second-tenant";

/**
 * Fixed code, display name, and reserved-domain contact email for the
 * dedicated second test tenant created once via POST /api/platform-admin/tenants
 * and reused on subsequent runs.
 */
export const SECOND_TENANT_SPEC = {
  code: "sr_live_doc_second_tenant",
  name: "SR Live Doc Second Tenant (Test Only)",
  contactEmail: "second-tenant-test@sr-live-doc.invalid",
} as const;

/** Expected ID produced by POST /api/platform-admin/tenants (`tenant-` + code with `_` -> `-`). */
export const SECOND_TENANT_ID = `tenant-${SECOND_TENANT_SPEC.code.replace(/_/g, "-")}`;

/**
 * Both values must match before an existing record is taken over. The role is
 * the least one that can read invoices and reports; an administrator could end
 * up as the tenant's last one, which the product refuses to suspend.
 */
export const SECOND_TENANT_MEMBER = {
  displayName: "Second tenant document check member",
  roleCode: "tenant_viewer",
} as const;
const BILLING_READ = "tenant:billing:read";

export const SECOND_TENANT_SESSION_ENV =
  "SR_LIVE_DOC_LIVE_SESSION_COOKIE_CROSS_TENANT";
const SESSION_COOKIE = "drts_tenant_session";
/** Shared with the tenant member of the four-portal journey. */
const RECIPIENT_ALIAS = "pwd-tenant";
const INVITATION_SUBJECT = "You're invited to join your DRTS tenant workspace";

const ID_TOKEN_ENV = {
  api: "SECOND_TENANT_API_ID_TOKEN",
  admin: "SECOND_TENANT_ADMIN_ID_TOKEN",
} as const;
const TIME_LIMIT_ENV = "SECOND_TENANT_TIME_LIMIT_SECONDS";
const DEFAULT_TIME_LIMIT_SECONDS = 30 * 60;
/** Google's ID tokens last an hour and the cleanup still needs them. */
const MAX_TIME_LIMIT_SECONDS = 40 * 60;
const MAIL_TIMEOUT_MS = 180_000;
const REQUEST_TIMEOUT_MS = 60_000;
/** Between asking the program to stop and stopping it. */
const KILL_GRACE_MS = 3_000;

type Step =
  | "deployment"
  | "recipient"
  | "tenant"
  | "member"
  | "mail"
  | "password"
  | "sign_in"
  | "read_back"
  | "command"
  | "cleanup";

export interface SecondTenantReceipt {
  schema: "shared-dev-second-tenant-session/v1";
  command: "run" | "cleanup";
  /** An offline test says nothing about shared dev. */
  evidenceClass: "offline_test" | "shared_dev_run";
  formalAcceptance: "not_decided_here";
  expectedSha: string;
  tenantCode: string;
  tenantId: string;
  tenant: "not_touched" | "created" | "reused" | "unknown";
  role: string;
  startedAt: string;
  finishedAt: string | null;
  /** `unfinished` is what a killed run leaves. */
  outcome: "unfinished" | "passed" | "failed";
  failure: {
    step: Step;
    code: string;
    httpStatus: number | null;
    detail: string | null;
  } | null;
  completedSteps: Step[];
  member: "not_touched" | "created" | "taken_over" | "unknown";
  readBack: { tenant: boolean; role: boolean; billingRead: boolean } | null;
  commandExitCode: number | null;
  cleanup: {
    /** The cleanup command never sees the token, so it cannot ask about it. */
    session:
      | "not_opened"
      | "revoked"
      | "still_open"
      | "unknown"
      | "not_checked";
    member:
      | "not_touched"
      | "not_found"
      | "suspended"
      | "still_active"
      | "unknown";
    adminSessions: "not_opened" | "closed" | "may_be_open";
    confirmed: boolean;
  };
}

/** Stand-ins for the outside calls. With any of them it is an offline test. */
export interface SecondTenantReplacements {
  fetch?: typeof fetch;
  describe?: DescribeService;
  askMailbox?: AskMailbox;
  killGraceMs?: number;
}

/** Only fixed words, never a response, an address or a caught message. */
class Stop extends Error {
  constructor(
    readonly code: string,
    readonly httpStatus: number | null = null,
    readonly detail: string | null = null,
  ) {
    super(code);
  }
}

function at(value: unknown, ...keys: string[]): unknown {
  return keys.reduce<unknown>(
    (current, key) =>
      current && typeof current === "object"
        ? (current as Record<string, unknown>)[key]
        : undefined,
    value,
  );
}

const succeeded = (status: number) => status >= 200 && status < 300;

// `name@1.2.3` in a stack trace is not an address.
const ADDRESS_PATTERN = /[\w.+-]+@(?:[\w-]+\.)+[A-Za-z]{2,}/g;

const redact = (text: string, secrets: readonly string[]) =>
  redactStringSecrets(text, secrets).replace(
    ADDRESS_PATTERN,
    "[REDACTED_ADDRESS]",
  );

// ---------------------------------------------------------------------------
// Inputs
// ---------------------------------------------------------------------------

function readArguments(args: readonly string[]) {
  const [command, separator, ...program] = args;
  if (command === "cleanup" && args.length === 1)
    return { command, program: [] } as const;
  if (command === "run" && separator === "--" && program.length > 0)
    return { command, program } as const;
  throw new LiveJourneyError("Use: run -- <program> [arguments], or cleanup.");
}

function readInputs(env: LiveEnv) {
  const required = (name: string) => {
    const value = env[name]?.trim();
    if (!value) throw new LiveJourneyError(`${name} is required.`);
    return value;
  };
  if (env.GITHUB_ACTIONS !== "true")
    throw new LiveJourneyError(
      "GITHUB_ACTIONS: only the hosted workflow may run this.",
    );
  if (env.DEV_GCP_PROJECT_ID !== PROJECT || env.DEV_GCP_REGION !== REGION)
    throw new LiveJourneyError(
      "DEV_GCP_PROJECT_ID and DEV_GCP_REGION are not the shared dev project and region.",
    );
  const expectedSha = required("EXPECTED_RUNTIME_SHA");
  if (!/^[0-9a-f]{40}$/.test(expectedSha))
    throw new LiveJourneyError("EXPECTED_RUNTIME_SHA must be a full SHA.");
  const limit = env[TIME_LIMIT_ENV]?.trim() || `${DEFAULT_TIME_LIMIT_SECONDS}`;
  if (!/^[1-9]\d{0,4}$/.test(limit) || Number(limit) > MAX_TIME_LIMIT_SECONDS)
    throw new LiveJourneyError(
      `${TIME_LIMIT_ENV} must be 1 to ${MAX_TIME_LIMIT_SECONDS}.`,
    );
  return {
    expectedSha,
    apiIdToken: required(ID_TOKEN_ENV.api),
    adminIdToken: required(ID_TOKEN_ENV.admin),
    timeLimitMs: Number(limit) * 1000,
  };
}

// ---------------------------------------------------------------------------
// The borrowed command
// ---------------------------------------------------------------------------

type ProgramEnd = "exited" | "timeout" | "interrupted" | "not_started";

/**
 * The program gets its own process group, so that whatever it started stops
 * with it and cannot keep using the session.
 */
function runProgram(
  [file, ...args]: readonly string[],
  options: {
    env: NodeJS.ProcessEnv;
    timeLimitMs: number;
    killGraceMs: number;
    interrupt: AbortSignal | undefined;
    onLine: (line: string) => void;
  },
): Promise<{ end: ProgramEnd; exitCode: number | null }> {
  return new Promise((resolve) => {
    let end: ProgramEnd = "exited";
    let force: NodeJS.Timeout | undefined;
    const child = spawn(file!, args, {
      detached: true,
      env: options.env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const signalGroup = (signal: NodeJS.Signals) => {
      try {
        if (child.pid) process.kill(-child.pid, signal);
      } catch {
        // Nobody of the group is left.
      }
    };
    const stop = (reason: ProgramEnd) => {
      if (end !== "exited") return;
      end = reason;
      signalGroup("SIGTERM");
      force = setTimeout(() => signalGroup("SIGKILL"), options.killGraceMs);
    };
    const onInterrupt = () => stop("interrupted");
    const limit = setTimeout(() => stop("timeout"), options.timeLimitMs);
    const finish = (exitCode: number | null) => {
      clearTimeout(limit);
      clearTimeout(force);
      options.interrupt?.removeEventListener("abort", onInterrupt);
      resolve({ end, exitCode });
    };
    options.interrupt?.addEventListener("abort", onInterrupt);
    // Whole lines, or a secret written in two parts would not be recognised.
    for (const stream of [child.stdout, child.stderr])
      createInterface({ input: stream }).on("line", options.onLine);
    child.on("error", () => {
      end = "not_started";
      finish(null);
    });
    child.on("exit", () => signalGroup("SIGKILL"));
    child.on("close", finish);
  });
}

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

/** Returns the exit code. `print` gets fixed text and redacted child output. */
export async function runSecondTenantCommand(
  args: readonly string[],
  env: LiveEnv,
  options: {
    evidenceDir?: string;
    interrupt?: AbortSignal;
    replace?: SecondTenantReplacements;
    print?: (line: string) => void;
  } = {},
): Promise<number> {
  const secrets: string[] = [];
  const print = (line: string) =>
    (options.print ?? console.log)(redact(line, secrets));
  try {
    const { command, program } = readArguments(args);
    const inputs = readInputs(env);
    secrets.push(inputs.apiIdToken, inputs.adminIdToken);
    const replace = options.replace ?? {};
    const receipt: SecondTenantReceipt = {
      schema: "shared-dev-second-tenant-session/v1",
      command,
      evidenceClass:
        replace.fetch || replace.describe || replace.askMailbox
          ? "offline_test"
          : "shared_dev_run",
      formalAcceptance: "not_decided_here",
      expectedSha: inputs.expectedSha,
      tenantCode: SECOND_TENANT_SPEC.code,
      tenantId: SECOND_TENANT_ID,
      tenant: "not_touched",
      role: SECOND_TENANT_MEMBER.roleCode,
      startedAt: new Date().toISOString(),
      finishedAt: null,
      outcome: "unfinished",
      failure: null,
      completedSteps: [],
      member: "not_touched",
      readBack: null,
      commandExitCode: null,
      cleanup: {
        session: command === "run" ? "not_opened" : "not_checked",
        member: "not_touched",
        adminSessions: "not_opened",
        confirmed: false,
      },
    };
    const directory = options.evidenceDir ?? EVIDENCE_DIR;
    const save = () =>
      writeFile(
        path.join(
          directory,
          command === "run" ? "receipt.json" : "cleanup.json",
        ),
        `${redact(JSON.stringify(receipt, null, 2), secrets)}\n`,
      );
    // Before any account exists: a full disk must not be found out later.
    await mkdir(directory, { recursive: true });
    await save();

    await lendSession({
      receipt,
      program,
      inputs,
      env,
      replace,
      secrets,
      print,
      interrupt: options.interrupt,
    });

    receipt.finishedAt = new Date().toISOString();
    const { failure, cleanup } = receipt;
    receipt.outcome = failure ? "failed" : "passed";
    await save();
    if (failure)
      print(
        `Stopped at ${failure.step}: ${failure.code}${failure.httpStatus === null ? "" : ` (HTTP ${failure.httpStatus})`}.${failure.detail ? ` ${failure.detail}` : ""}`,
      );
    print(
      `Cleanup: session ${cleanup.session}, member ${cleanup.member}, admin sessions ${cleanup.adminSessions}.`,
    );
    if (!cleanup.confirmed)
      print(
        "The cleanup is not confirmed. Run the cleanup command, with the version now deployed if it changed.",
      );
    print(
      `Second tenant session (${receipt.evidenceClass}): ${receipt.outcome}.`,
    );
    return failure ? 1 : 0;
  } catch (error) {
    print(
      error instanceof LiveJourneyError
        ? error.message
        : "The command failed; details are withheld.",
    );
    return 1;
  }
}

/** Fills in the receipt. A failure is recorded there and not thrown. */
async function lendSession({
  receipt,
  program,
  inputs,
  env,
  replace,
  secrets,
  print,
  interrupt,
}: {
  receipt: SecondTenantReceipt;
  program: readonly string[];
  inputs: ReturnType<typeof readInputs>;
  env: LiveEnv;
  replace: SecondTenantReplacements;
  secrets: string[];
  print: (line: string) => void;
  interrupt: AbortSignal | undefined;
}): Promise<void> {
  const { cleanup } = receipt;
  let tenantId: string = SECOND_TENANT_ID;
  const tenantHeaders = () => ({ "x-tenant-id": tenantId });
  const tenantOrigin = liveOrigin("tenant");
  let step: Step = "deployment";
  let recipient = "";
  let sessionToken = "";
  /** A response without the expected version was seen. */
  let otherVersion = false;
  /** Stopping now would leave the account open, so it is only recorded. */
  let cleaning = receipt.command === "cleanup";

  // ----- requests -----

  /**
   * Every response passes here, also those of createLiveApi's own sign-in and
   * sign-out. It must not throw: createLiveApi has to see the answer to its
   * sign-in, or it cannot close that session. `requireVersion` stops the run.
   */
  const watchedFetch: typeof fetch = async (input, init) => {
    const response = await (replace.fetch ?? fetch)(input, init);
    if (response.headers.get("x-drts-candidate-sha") !== inputs.expectedSha)
      otherVersion = true;
    return response;
  };
  const requireVersion = (httpStatus: number | null = null) => {
    if (otherVersion && !cleaning)
      throw new Stop("deployment_mismatch", httpStatus);
  };

  // Its `provenance` is `test_double` because of `watchedFetch`; the receipt's
  // evidenceClass is decided from this module's own replacements instead.
  const api = createLiveApi({
    expectedSha: inputs.expectedSha,
    apiIdToken: inputs.apiIdToken,
    adminIdToken: inputs.adminIdToken,
    replace: { fetch: watchedFetch, nowMs: Date.now },
  });
  const send = async (request: Parameters<typeof api.send>[0]) => {
    cleanup.adminSessions = "may_be_open";
    const response = await api.send(request).catch((error: unknown) => {
      requireVersion();
      throw new Stop(
        "request_failed",
        null,
        error instanceof LiveJourneyError ? error.message : null,
      );
    });
    requireVersion(response.status);
    return response;
  };

  /** Gets the proof for one action, then sends that action. */
  const sendPrivileged = async (
    pathname: string,
    body: unknown,
    extraHeaders: Record<string, string> = tenantHeaders(),
  ) => {
    const proof = await send({
      method: "POST",
      path: "/api/identity/step-up-proofs",
      headers: {},
      body: {
        method: "POST",
        path: pathname,
        reason: "SR-LIVE-DOC-001 cross-tenant document check",
      },
    });
    const reference = at(proof.body, "data", "step_up_reference");
    if (typeof reference !== "string")
      throw new Stop("step_up_failed", proof.status);
    secrets.push(reference);
    return () =>
      send({
        method: "POST",
        path: pathname,
        headers: { ...extraHeaders, "x-drts-step-up-reference": reference },
        body,
      });
  };

  const askConsole = async (
    pathname: string,
    init: { body?: unknown; cookie?: string },
  ) =>
    watchedFetch(new URL(pathname, tenantOrigin), {
      method: init.body === undefined ? "GET" : "POST",
      redirect: "error",
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      headers: {
        "content-type": "application/json",
        ...(init.cookie ? { cookie: init.cookie } : {}),
      },
      ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
    }).catch(() => {
      throw new Stop("request_failed");
    });

  /** Only for waits that change nothing; a request is always waited for. */
  const unlessInterrupted = async <T>(work: Promise<T>): Promise<T> => {
    let onAbort = () => {};
    const interrupted = new Promise<never>((_resolve, reject) => {
      onAbort = () => reject(new Stop("interrupted"));
      if (cleaning) return;
      if (interrupt?.aborted) onAbort();
      interrupt?.addEventListener("abort", onAbort);
    });
    return Promise.race([work, interrupted]).finally(() =>
      interrupt?.removeEventListener("abort", onAbort),
    );
  };

  const perform = async <T>(name: Step, work: () => Promise<T>): Promise<T> => {
    step = name;
    if (interrupt?.aborted && !cleaning) throw new Stop("interrupted");
    const result = await work();
    receipt.completedSteps.push(name);
    return result;
  };

  // ----- steps -----

  const readDeployment = async () => {
    const reader = createDeploymentReader(replace.describe);
    const rows = await unlessInterrupted(
      Promise.all(
        (["api", "admin", "tenant"] as const).map((service) =>
          reader.readRow(service),
        ),
      ),
    ).catch((error: unknown) => {
      if (error instanceof LiveJourneyError)
        throw new Stop("deployment_unreadable", null, error.message);
      throw error;
    });
    const other = rows.filter((row) => row.sha !== inputs.expectedSha);
    if (other.length > 0) {
      otherVersion = true;
      if (!cleaning)
        throw new Stop(
          "deployment_mismatch",
          null,
          `Not the expected SHA: ${other.map((row) => row.service).join(", ")}.`,
        );
    }
    return rows[0]!.revision;
  };

  const resolveRecipient = async (revision: string) => {
    const answer = await unlessInterrupted(
      (replace.askMailbox ?? askMailboxHelper)(
        { mode: "resolve", aliases: { tenant: RECIPIENT_ALIAS }, revision },
        120_000,
      ),
    ).catch((error: unknown) => {
      if (!(error instanceof MailboxHelperError)) throw error;
      if (error.missingAliases.length === 0)
        throw new Stop("mailbox_unavailable", null, `${error.stage}.`);
      throw new Stop(
        "recipient_not_allowed",
        null,
        `Add this mailbox alias to drts-dev-smtp-recipient-allowlist as a full address, then deploy: ${RECIPIENT_ALIAS}.`,
      );
    });
    const mailbox = String(at(answer, "mailbox") ?? "");
    const address = String(
      at(answer, "recipients", "tenant") ?? "",
    ).toLowerCase();
    secrets.push(mailbox, address, encodeURIComponent(address));
    if (!isAuthorizedRecipient(address, mailbox))
      throw new Stop("recipient_not_allowed");
    recipient = address;
  };

  /** Looks up the dedicated test tenant without modifying anything. */
  const findTenant = async (): Promise<
    { id: string; status: unknown } | "none"
  > => {
    const { status, body } = await send({
      method: "GET",
      path: "/api/platform-admin/tenants",
      headers: {},
      body: undefined,
    });
    const items = at(body, "data", "items");
    if (status !== 200 || !Array.isArray(items))
      throw new Stop("tenant_unreadable", status);
    const matches = items.filter(
      (item) =>
        at(item, "code") === SECOND_TENANT_SPEC.code ||
        at(item, "id") === SECOND_TENANT_ID,
    );
    if (matches.length === 0) return "none";
    if (matches.length > 1) throw new Stop("tenant_mismatch", status);
    const row = matches[0];
    const id = at(row, "id");
    const code = at(row, "code");
    const name = at(row, "name");
    if (
      typeof id !== "string" ||
      id !== SECOND_TENANT_ID ||
      code !== SECOND_TENANT_SPEC.code
    )
      throw new Stop("tenant_mismatch", status);
    if (name !== SECOND_TENANT_SPEC.name)
      throw new Stop("tenant_name_mismatch", status);
    return { id, status: at(row, "status") };
  };

  const ensureTenant = async () => {
    const existing = await findTenant();
    if (existing !== "none") {
      if (existing.status !== "active")
        throw new Stop("tenant_not_active", 200);
      tenantId = existing.id;
      receipt.tenantId = tenantId;
      receipt.tenant = "reused";
      return;
    }
    const create = await sendPrivileged(
      "/api/platform-admin/tenants",
      {
        code: SECOND_TENANT_SPEC.code,
        name: SECOND_TENANT_SPEC.name,
        status: "active",
        enabledModules: ["enterprise_dispatch", "billing", "reporting"],
        bootstrapAdminEmail: SECOND_TENANT_SPEC.contactEmail,
      },
      {},
    );
    receipt.tenant = "unknown";
    const created = await create();
    if (created.status >= 400 && created.status < 500)
      receipt.tenant = "not_touched";
    if (created.status !== 201)
      throw new Stop("tenant_create_failed", created.status);
    const createdId = at(created.body, "data", "id");
    const createdCode = at(created.body, "data", "code");
    const createdName = at(created.body, "data", "name");
    const createdStatus = at(created.body, "data", "status");
    if (
      typeof createdId !== "string" ||
      createdId !== SECOND_TENANT_ID ||
      createdCode !== SECOND_TENANT_SPEC.code ||
      createdName !== SECOND_TENANT_SPEC.name
    )
      throw new Stop("tenant_mismatch", created.status);
    if (createdStatus !== "active")
      throw new Stop("tenant_not_active", created.status);
    tenantId = createdId;
    receipt.tenantId = tenantId;
    receipt.tenant = "created";
  };

  /** The one record with this address, and only when it is this module's own. */
  const findMember = async (): Promise<
    { userId: string; status: unknown } | "none" | "not_ours"
  > => {
    const { status, body } = await send({
      method: "GET",
      path: "/api/tenant/users",
      headers: tenantHeaders(),
      body: undefined,
    });
    const items = at(body, "data", "items");
    if (status !== 200 || !Array.isArray(items))
      throw new Stop("member_list_unreadable", status);
    const [row, ...others] = items.filter(
      (item) => String(at(item, "email")).toLowerCase() === recipient,
    );
    if (row === undefined) return "none";
    const userId = at(row, "user_id");
    return others.length === 0 &&
      typeof userId === "string" &&
      /^[A-Za-z0-9_-]+$/.test(userId) &&
      at(row, "display_name") === SECOND_TENANT_MEMBER.displayName &&
      at(row, "role_code") === SECOND_TENANT_MEMBER.roleCode
      ? { userId, status: at(row, "status") }
      : "not_ours";
  };

  const setMemberStatus = async (userId: string, status: string) =>
    (
      await sendPrivileged(`/api/tenant/users/${userId}/role`, {
        roleCode: SECOND_TENANT_MEMBER.roleCode,
        status,
      })
    )();

  /** Creates the member, or invites the one of an earlier run again. */
  const issueInvitation = async () => {
    const existing = await findMember();
    if (existing === "not_ours") throw new Stop("member_not_ours");
    if (existing === "none") {
      const create = await sendPrivileged("/api/tenant/users", {
        email: recipient,
        ...SECOND_TENANT_MEMBER,
      });
      receipt.member = "unknown";
      const { status, body } = await create();
      if (status >= 400 && status < 500) receipt.member = "not_touched";
      if (status !== 201) throw new Stop("invitation_refused", status);
      receipt.member = "created";
      return at(body, "data", "invitation");
    }
    receipt.member = "taken_over";
    if (existing.status !== "invited") {
      // Also ends every session of a member that a killed run left active.
      const { status } = await setMemberStatus(existing.userId, "invited");
      if (!succeeded(status)) throw new Stop("invitation_refused", status);
    }
    const { status, body } = await send({
      method: "POST",
      path: `/api/tenant/users/${existing.userId}/invitation/resend`,
      headers: tenantHeaders(),
      body: {},
    });
    if (!succeeded(status)) throw new Stop("invitation_refused", status);
    return at(body, "data");
  };

  const mailbox = createLiveMailbox(replace.askMailbox);
  const mailboxStop = (error: unknown): never => {
    if (!(error instanceof MailboxHelperError)) throw error;
    throw error.stage === "message_not_found_before_deadline" ||
      error.stage === "mailbox_helper_timeout"
      ? new Stop("mail_timeout")
      : new Stop("mailbox_unavailable", null, `${error.stage}.`);
  };

  const invite = async () => {
    const afterUid = await unlessInterrupted(mailbox.baselineUid()).catch(
      mailboxStop,
    );
    const invitation = await issueInvitation();
    const expiresAt = at(invitation, "expires_at");
    if (
      at(invitation, "delivery_status") !== "delivered" ||
      typeof expiresAt !== "string"
    )
      throw new Stop("invitation_not_delivered");
    return { afterUid, expiresAt };
  };

  const readInvitation = async ({
    afterUid,
    expiresAt,
  }: Awaited<ReturnType<typeof invite>>) => {
    const mail = await unlessInterrupted(
      mailbox.waitForMail({
        recipient,
        subject: INVITATION_SUBJECT,
        afterUid,
        expectedExpiresAt: expiresAt,
        timeoutMs: MAIL_TIMEOUT_MS,
      }),
    ).catch(mailboxStop);
    if (!mail) throw new Stop("mail_timeout");
    // Only the expiry ties a new mail to the invitation just issued.
    const mailExpiry = /^This invitation expires at (\S+)\.\r?$/m.exec(
      mail.body,
    )?.[1];
    if (
      mail.uid <= afterUid ||
      mail.subject !== INVITATION_SUBJECT ||
      mail.recipients.length !== 1 ||
      mail.recipients[0]!.toLowerCase() !== recipient ||
      Date.parse(mailExpiry ?? "") !== Date.parse(expiresAt)
    )
      throw new Stop("mail_unexpected");
    try {
      const link = extractInvitationLink(mail.body, `${tenantOrigin}/invite`);
      secrets.push(link.acceptUrl, link.rawTokenForNavigationOnly);
      return link.rawTokenForNavigationOnly;
    } catch {
      throw new Stop("mail_unexpected");
    }
  };

  const setPassword = async (invitationToken: string) => {
    const password = `Aa7!${randomBytes(24).toString("base64url")}`;
    secrets.push(password);
    const response = await askConsole(
      "/api/auth/tenant/invitation/accept-with-password",
      { body: { invitationToken, password } },
    );
    requireVersion(response.status);
    if (!succeeded(response.status))
      throw new Stop("password_refused", response.status);
    return password;
  };

  const signIn = async (password: string) => {
    cleanup.session = "unknown";
    const response = await askConsole("/api/auth/tenant/password-login", {
      // Without the tenant, the API picks whichever member of this address
      // changed last, which may be the one of the four-portal journey.
      body: { email: recipient, password, tenantId },
    });
    const cookie = response.headers
      .getSetCookie()
      .map((value) => value.split(";")[0]!)
      .find((value) => value.startsWith(`${SESSION_COOKIE}=`));
    sessionToken = cookie?.slice(SESSION_COOKIE.length + 1) ?? "";
    // Kept before the version is checked, so that it can always be revoked.
    if (sessionToken) secrets.push(sessionToken);
    if (response.status >= 400 && response.status < 500)
      cleanup.session = "not_opened";
    requireVersion(response.status);
    if (!succeeded(response.status))
      throw new Stop("sign_in_refused", response.status);
    if (!/^[\w-]+\.[\w-]+\.[\w-]+$/.test(sessionToken))
      throw new Stop("no_session_cookie", response.status);
  };

  /** Asked through the console with the cookie, as the borrowed command will. */
  const readBack = async () => {
    const response = await askConsole("/api/auth/session", {
      cookie: `${SESSION_COOKIE}=${sessionToken}`,
    });
    requireVersion(response.status);
    const data = at(await response.json().catch(() => null), "data");
    const identity = at(data, "identity");
    const roles = at(identity, "roles");
    const scopes = at(identity, "scopes");
    receipt.readBack = {
      tenant:
        at(data, "active") === true &&
        at(identity, "realm") === "tenant" &&
        at(identity, "tenant_id") === tenantId,
      role:
        Array.isArray(roles) &&
        roles.length === 1 &&
        roles[0] === SECOND_TENANT_MEMBER.roleCode,
      billingRead: Array.isArray(scopes) && scopes.includes(BILLING_READ),
    };
    const wrong = Object.entries(receipt.readBack)
      .filter(([, matches]) => !matches)
      .map(([name]) => name);
    if (wrong.length > 0)
      throw new Stop(
        "session_mismatch",
        response.status,
        `Not as expected: ${wrong.join(", ")}.`,
      );
  };

  const runBorrower = async () => {
    const childEnv: NodeJS.ProcessEnv = {
      ...env,
      [SECOND_TENANT_SESSION_ENV]: sessionToken,
    };
    // The program needs the session, not the tokens it was made with.
    for (const name of Object.values(ID_TOKEN_ENV)) delete childEnv[name];
    const { end, exitCode } = await runProgram(program, {
      env: childEnv,
      timeLimitMs: inputs.timeLimitMs,
      killGraceMs: replace.killGraceMs ?? KILL_GRACE_MS,
      interrupt,
      onLine: print,
    });
    receipt.commandExitCode = exitCode;
    if (end === "interrupted") throw new Stop("interrupted");
    if (end !== "exited") throw new Stop(`command_${end}`);
    if (exitCode !== 0) throw new Stop("command_failed");
  };

  // ----- cleanup -----

  const closeMember = async () => {
    if (receipt.command === "run" && receipt.member === "not_touched")
      return "not_touched";
    if (receipt.command === "cleanup") {
      const existing = await findTenant();
      if (existing === "none") return "not_found";
      tenantId = existing.id;
      receipt.tenantId = tenantId;
    }
    const found = await findMember();
    // After an unanswered request the member may still be on its way.
    if (found === "none")
      return receipt.command === "cleanup" ? "not_found" : "unknown";
    if (found === "not_ours") return "unknown";
    if (found.status === "suspended") return "suspended";
    await setMemberStatus(found.userId, "suspended").catch(() => null);
    // The list decides, not the answer: it may be lost, or be wrong.
    const after = await findMember();
    return typeof after === "object" && after.status === "suspended"
      ? "suspended"
      : "still_active";
  };

  const askWithSession = (method: "GET" | "POST", pathname: string) =>
    send({
      method,
      path: pathname,
      headers: { "x-drts-authorization": `Bearer ${sessionToken}` },
      body: method === "POST" ? {} : undefined,
      anonymous: true,
    }).catch(() => null);

  const cleanUp = async () => {
    if (sessionToken) await askWithSession("POST", "/api/auth/logout");
    cleanup.member = await closeMember().catch(() => "unknown" as const);
    if (sessionToken) {
      const probe = await askWithSession("GET", "/api/auth/session");
      // Cloud Run also answers 401, for its own reasons and without this code.
      if (probe?.status === 401)
        cleanup.session =
          at(probe.body, "error", "code") === "JWT_INVALID"
            ? "revoked"
            : "unknown";
      else cleanup.session = probe?.status === 200 ? "still_open" : "unknown";
    }
    if (cleanup.adminSessions === "may_be_open" && (await api.close()))
      cleanup.adminSessions = "closed";
    cleanup.confirmed =
      ["not_opened", "revoked", "not_checked"].includes(cleanup.session) &&
      ["not_touched", "not_found", "suspended"].includes(cleanup.member) &&
      cleanup.adminSessions !== "may_be_open";
  };

  // ----- order -----

  const fail = (error: unknown) => {
    const stop = error instanceof Stop ? error : new Stop("unexpected_error");
    receipt.failure ??= {
      step,
      code: stop.code,
      httpStatus: stop.httpStatus,
      detail: stop.detail,
    };
  };
  try {
    const revision = await perform("deployment", readDeployment);
    await perform("recipient", () => resolveRecipient(revision));
    if (receipt.command === "run") {
      await perform("tenant", ensureTenant);
      const invitation = await perform("member", invite);
      const token = await perform("mail", () => readInvitation(invitation));
      const password = await perform("password", () => setPassword(token));
      await perform("sign_in", () => signIn(password));
      await perform("read_back", readBack);
      await perform("command", runBorrower);
    }
  } catch (error) {
    fail(error);
  }
  cleaning = true;
  // Without the address there is nothing to look for, and nothing was made.
  if (recipient) {
    step = "cleanup";
    await cleanUp();
  } else cleanup.confirmed = receipt.command === "run";
  if (otherVersion) fail(new Stop("deployment_mismatch"));
  if (!cleanup.confirmed) fail(new Stop("cleanup_not_confirmed"));
}

/** The first signal asks for the cleanup; later ones must not cut it short. */
export function listenForInterrupt(target: EventEmitter = process) {
  const controller = new AbortController();
  const onSignal = () => controller.abort();
  target.on("SIGINT", onSignal).on("SIGTERM", onSignal);
  return {
    signal: controller.signal,
    stop: () => {
      target.off("SIGINT", onSignal).off("SIGTERM", onSignal);
    },
  };
}

if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
)
  void runSecondTenantCommand(process.argv.slice(2), process.env, {
    interrupt: listenForInterrupt().signal,
  }).then((code) => {
    // Not left to the event loop: an abandoned mailbox search would hold it.
    process.exit(code);
  });
