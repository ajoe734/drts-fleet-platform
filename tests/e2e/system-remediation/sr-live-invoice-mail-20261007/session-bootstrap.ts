/**
 * SR-LIVE-INVOICE-MAIL-20261007: prepares everything the live invoice mail run
 * needs, in this order: primary tenant_admin session, authorized recipient,
 * primary invoice, second tenant session and invoice, read-only account.
 *
 * Session minting, target validation and alias derivation are imported from
 * SR-LIVE-MAIL-001. The primary tenant and the API origin come from that
 * card's variables; the authorization to send invoice mail does not.
 *
 * Nothing here contacts a network when imported: `main()` is the only place
 * real gcloud and Google calls are wired in.
 */
import { execFileSync } from "node:child_process";
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { googleAssertionSource } from "../sr-live-mail-001/fresh-assertion";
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
  privateStatePath,
  provisionViewer,
  selectInvoice,
  sha256,
  type FixtureApi,
  type SelectedInvoice,
  type ViewerDeps,
} from "./invoice-fixture";

export type InvoiceMailEnv = Record<string, string | undefined>;

export const SESSION_KEYS = {
  primary: "DRTS_LIVE_INVOICE_MAIL_ROLE_SESSION_TOKEN",
  readOnly: "DRTS_LIVE_INVOICE_MAIL_READ_ONLY_TOKEN",
  secondTenant: "DRTS_LIVE_INVOICE_MAIL_SECOND_TENANT_TOKEN",
} as const;

/** The only two inputs besides authorization that a person has to provide. */
export const SECOND_TENANT_INPUTS = [
  "DRTS_LIVE_INVOICE_MAIL_SECOND_TENANT_ID",
  "DRTS_LIVE_INVOICE_MAIL_SECOND_TENANT_ACTOR_ID",
] as const;

const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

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

/**
 * Reuses SR-LIVE-MAIL-001's target variables, but the authorization is always
 * this card's own: a mail authorization must never allow invoice mail.
 */
export function validateInvoiceMailInputs(
  env: InvoiceMailEnv,
): MailSessionConfig {
  return validateMailSessionInputs({
    ...env,
    DRTS_LIVE_MAIL_TEST_AUTHORIZED: env.DRTS_LIVE_INVOICE_MAIL_TEST_AUTHORIZED,
    DRTS_LIVE_MAIL_STEP_UP_ACTION_ID: "tenant:billing:profile:update",
  });
}

export function portalOrigin(env: InvoiceMailEnv): string {
  const value = (env.DEV_TENANT_CONSOLE_ORIGIN ?? "").replace(/\/$/, "");
  const url = new URL(value);
  if (url.protocol !== "https:" || url.origin !== value)
    throw new Error("DEV_TENANT_CONSOLE_ORIGIN must be an HTTPS origin");
  return value;
}

/** A malformed or repeated tenant is as unusable as a missing one. */
export function missingSecondTenantInputs(
  env: InvoiceMailEnv,
  primaryTenantId: string,
): string[] {
  return SECOND_TENANT_INPUTS.filter((name) => {
    const value = env[name]?.trim() ?? "";
    return !UUID.test(value) || value === primaryTenantId;
  });
}

export interface AssertionSource {
  next(): Promise<string>;
}

/** Claims are recorded as observed; the API already verified the token. */
export function observedSession(exportKey: string, token: string) {
  let claims: {
    sub?: unknown;
    tenantId?: unknown;
    roles?: unknown;
    scopes?: unknown;
  } = {};
  try {
    claims = JSON.parse(
      Buffer.from(token.split(".")[1] ?? "", "base64url").toString("utf8"),
    );
  } catch {
    // An unreadable token stays without claims, which the gate rejects.
  }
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
): Promise<string> {
  for (let attempt = 1; ; attempt++) {
    const assertion = await assertions.next();
    try {
      const { sessionToken } = await mintTenantAdminSession(config, {
        fetch,
        mask,
        readGoogleIdToken: () => assertion,
        onSessionIssued,
      });
      return sessionToken;
    } catch (error) {
      if (!(error instanceof AssertionReplayError) || attempt >= 3) throw error;
    }
  }
}

export interface InvoiceBootstrapDeps {
  mask: (value: string) => void;
  appendEnvironment: (path: string, value: string) => void;
  readMailbox: (config: MailSessionConfig) => string;
  assertions: (config: MailSessionConfig) => AssertionSource;
  observeMailbox?: ViewerDeps["observeMailbox"];
  pollReceipt?: ViewerDeps["pollReceipt"];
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
      ),
    });

    stage = "primary-session";
    const primary = await admin(config, SESSION_KEYS.primary);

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
      stage = "second-tenant-session";
      const second = await admin(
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
