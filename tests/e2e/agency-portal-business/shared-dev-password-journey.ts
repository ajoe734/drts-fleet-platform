/**
 * Shared-dev runner for the four-portal invitation, password, TOTP, logout and
 * password-reset journey (built by PWD-LOGIN-012-DEV for PWD-LOGIN-012).
 *
 * The step order follows four-portal-password-journey.spec.ts, which stays the
 * CI rehearsal on local servers. This module holds no credentials and opens no
 * connection by itself. shared-dev-password-journey-live.ts injects the
 * browser, the mailbox reader, the authenticated API sender and the deployment
 * reader; .github/workflows/shared-dev-password-journey.yml runs it.
 *
 * What the injected parts must do:
 * - api.send: add the platform-admin and Cloud Run invoker credentials, except
 *   the platform-admin one on an `anonymous` request.
 * - deployment.read: read the serving revision and its DRTS_CANDIDATE_SHA, as
 *   tests/e2e/fleet-human-role-hosted/runtime-check.py does.
 * - mailbox: return only mail for the exact recipient and subject with an IMAP
 *   UID above `afterUid`.
 *
 * Password and TOTP belong to one identity, so an address that finished the
 * journey cannot be invited again as it is. After the portals, each account
 * signs in once with a recovery code, which removes its TOTP, and is then
 * disabled. The receipt's `cleanup` says which addresses can be used again.
 */
import { randomBytes } from "node:crypto";

import type { Browser, BrowserContext, Locator, Page } from "@playwright/test";

import {
  SIMULATED_AUTHENTICATOR_DEVICE_LABEL,
  SimulatedTotpAuthenticatorDevice,
  assertNoLeakedSecretsInEvidence,
  extractInvitationLink,
  extractPasswordResetTarget,
  redactHostedJourneySecrets,
  type SimulatedTotpNextCodeOptions,
} from "./totp-authenticator-fixture";

// ---------------------------------------------------------------------------
// Inputs and checks that run before any browser or request
// ---------------------------------------------------------------------------

export type JourneyService =
  | "tenant"
  | "enterprise"
  | "agency"
  | "fleet"
  | "api";
export type JourneyPortal = Exclude<JourneyService, "api">;
export type JourneyRealm = "tenant" | "agency" | "partner";
type AccountOwner = Exclude<JourneyPortal, "enterprise">;

const PORTALS: readonly JourneyPortal[] = [
  "tenant",
  "enterprise",
  "agency",
  "fleet",
];
const SERVICES: readonly JourneyService[] = [...PORTALS, "api"];

/**
 * Exact Cloud Run services of the shared dev project (`DEV_*_ORIGIN` repository
 * variables, project drts-dev-devcc-20260825). `*.smarttransport.tw` is absent
 * on purpose: the `PROD_*_ORIGIN` variables point there.
 */
export const SHARED_DEV_SERVICES: Readonly<
  Record<JourneyService, { serviceName: string; host: string }>
> = {
  tenant: sharedDevService("drts-dev-tenant-console-web"),
  enterprise: sharedDevService("drts-dev-enterprise-dispatch-web"),
  agency: sharedDevService("drts-dev-agency-portal-web"),
  fleet: sharedDevService("drts-dev-fleet-partner-portal-web"),
  api: sharedDevService("drts-dev-api"),
};

function sharedDevService(serviceName: string) {
  return { serviceName, host: `${serviceName}-r6ykdme3wa-uc.a.run.app` };
}

const PORTAL_NAMES: Record<JourneyPortal, string> = {
  tenant: "tenant-console-web",
  enterprise: "enterprise-dispatch-web",
  agency: "agency-portal-web",
  fleet: "fleet-partner-portal-web",
};
const REALMS: Record<JourneyPortal, JourneyRealm> = {
  tenant: "tenant",
  enterprise: "tenant",
  agency: "agency",
  fleet: "partner",
};

export type JourneyInput = Readonly<Record<string, string | undefined>>;

export interface JourneyDeployment {
  origin: string;
  sha: string;
  revision: string;
}

export interface SharedDevJourneyConfig {
  services: Record<JourneyService, JourneyDeployment>;
  mailbox: string;
  /** Enterprise Dispatch signs in with the tenant member. */
  recipients: Record<AccountOwner, string>;
  tenantId: string;
  agencyId: string;
  fleetPartnerId: string;
  fleetEntrySlug: string;
}

const inputPrefix = "PWD_JOURNEY_";
const serviceField = (
  service: JourneyService,
  part: "ORIGIN" | "SHA" | "REVISION",
) => `${inputPrefix}${service.toUpperCase()}_${part}`;
const recipientField = (owner: AccountOwner) =>
  `${inputPrefix}${owner.toUpperCase()}_RECIPIENT`;
const ACCOUNT_OWNERS: readonly AccountOwner[] = ["tenant", "agency", "fleet"];

export const REQUIRED_JOURNEY_FIELDS: readonly string[] = [
  ...SERVICES.flatMap((service) => [
    serviceField(service, "ORIGIN"),
    serviceField(service, "SHA"),
    serviceField(service, "REVISION"),
  ]),
  "PWD_JOURNEY_MAILBOX",
  ...ACCOUNT_OWNERS.map(recipientField),
  "PWD_JOURNEY_TENANT_ID",
  "PWD_JOURNEY_AGENCY_ID",
  "PWD_JOURNEY_FLEET_PARTNER_ID",
  "PWD_JOURNEY_FLEET_ENTRY_SLUG",
];

/** Names the fields only; a rejected value may be an address or a token. */
export class JourneyInputError extends Error {
  constructor(
    readonly missingFields: readonly string[],
    readonly rejectedFields: readonly { field: string; reason: string }[] = [],
  ) {
    super(
      [
        missingFields.length
          ? `Missing required fields: ${missingFields.join(", ")}.`
          : "",
        rejectedFields.length
          ? `Rejected fields: ${rejectedFields
              .map(({ field, reason }) => `${field} (${reason})`)
              .join(", ")}.`
          : "",
      ]
        .filter(Boolean)
        .join(" "),
    );
    this.name = "JourneyInputError";
  }
}

function originRejection(value: string, service: JourneyService) {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return "not_a_url";
  }
  if (url.protocol !== "https:") return "https_required";
  if (url.username || url.password) return "credentials_not_allowed";
  if (url.hostname !== SHARED_DEV_SERVICES[service].host)
    return "host_not_in_shared_dev_allowlist";
  // Rejects ports, paths, queries and fragments in one comparison.
  const origin = `https://${url.hostname}`;
  if (value !== origin && value !== `${origin}/`) return "bare_origin_required";
  return null;
}

const MAILBOX_PATTERN = /^[a-z0-9._-]+@[a-z0-9-]+(?:\.[a-z0-9-]+)+$/;

export function isAuthorizedRecipient(recipient: string, mailbox: string) {
  if (recipient !== recipient.trim()) return false;
  const normalizedMailbox = mailbox.trim().toLowerCase();
  if (!MAILBOX_PATTERN.test(normalizedMailbox)) return false;
  const [local, domain] = normalizedMailbox.split("@");
  const [recipientLocal, recipientDomain, ...rest] = recipient
    .toLowerCase()
    .split("@");
  if (!local || !domain || rest.length > 0 || recipientDomain !== domain)
    return false;
  if (recipientLocal === local) return true;
  return (
    recipientLocal!.startsWith(`${local}+`) &&
    /^[a-z0-9._-]+$/.test(recipientLocal!.slice(local.length + 1))
  );
}

export function loadSharedDevJourneyConfig(
  input: JourneyInput,
): SharedDevJourneyConfig {
  const read = (field: string) => input[field]?.trim() ?? "";
  const missing = REQUIRED_JOURNEY_FIELDS.filter((field) => !read(field));
  if (missing.length > 0) throw new JourneyInputError(missing);

  const rejected: { field: string; reason: string }[] = [];
  const reject = (field: string, reason: string) =>
    rejected.push({ field, reason });

  const services = {} as Record<JourneyService, JourneyDeployment>;
  for (const service of SERVICES) {
    const origin = read(serviceField(service, "ORIGIN"));
    const sha = read(serviceField(service, "SHA"));
    const revision = read(serviceField(service, "REVISION"));
    const rejection = originRejection(origin, service);
    if (rejection) reject(serviceField(service, "ORIGIN"), rejection);
    if (!/^[0-9a-f]{40}$/.test(sha))
      reject(serviceField(service, "SHA"), "full_commit_sha_required");
    const { serviceName } = SHARED_DEV_SERVICES[service];
    if (
      !revision.startsWith(`${serviceName}-`) ||
      !/^[a-z0-9-]+$/.test(revision)
    )
      reject(serviceField(service, "REVISION"), "not_a_revision_of_service");
    services[service] = {
      origin: `https://${SHARED_DEV_SERVICES[service].host}`,
      sha,
      revision,
    };
  }

  const mailbox = read("PWD_JOURNEY_MAILBOX").toLowerCase();
  if (!MAILBOX_PATTERN.test(mailbox))
    reject("PWD_JOURNEY_MAILBOX", "plain_mailbox_address_required");
  const recipients = {} as Record<AccountOwner, string>;
  for (const owner of ACCOUNT_OWNERS) {
    const recipient = read(recipientField(owner)).toLowerCase();
    if (!isAuthorizedRecipient(recipient, mailbox))
      reject(recipientField(owner), "not_the_test_mailbox_or_its_alias");
    // Password and TOTP belong to one identity, so a shared address would find
    // the second factor already enrolled at the next portal.
    else if (Object.values(recipients).includes(recipient))
      reject(recipientField(owner), "recipient_already_used");
    recipients[owner] = recipient;
  }

  const identifier = (field: string) => {
    const value = read(field);
    if (!/^[A-Za-z0-9_-]+$/.test(value)) reject(field, "invalid_identifier");
    return value;
  };
  const config: SharedDevJourneyConfig = {
    services,
    mailbox,
    recipients,
    tenantId: identifier("PWD_JOURNEY_TENANT_ID"),
    agencyId: identifier("PWD_JOURNEY_AGENCY_ID"),
    fleetPartnerId: identifier("PWD_JOURNEY_FLEET_PARTNER_ID"),
    fleetEntrySlug: identifier("PWD_JOURNEY_FLEET_ENTRY_SLUG"),
  };
  if (rejected.length > 0) throw new JourneyInputError([], rejected);
  return config;
}

// ---------------------------------------------------------------------------
// Injected parts
// ---------------------------------------------------------------------------

/** Anything other than "live" makes the whole receipt an offline test. */
export type Provenance = "live" | "test_double";

export interface JourneyApi {
  provenance: Provenance;
  send(request: {
    method: "GET" | "POST";
    path: string;
    headers: Record<string, string>;
    /** Undefined on GET. */
    body: unknown;
    /** A member's own request: must go out without the platform admin. */
    anonymous?: true;
  }): Promise<{
    status: number;
    body: unknown;
    /** The response's `x-drts-candidate-sha` header. */
    candidateSha: string | null;
  }>;
}

export interface JourneyDeploymentReader {
  provenance: Provenance;
  read(
    service: JourneyService,
    origin: string,
  ): Promise<{ sha: string; revision: string }>;
}

export interface JourneyClock {
  provenance?: Provenance;
  nowMs(): number;
  waitFn?: (ms: number) => Promise<void>;
}

export interface JourneyMail {
  uid: number;
  recipients: readonly string[];
  subject?: string;
  body: string;
}

export interface JourneyMailbox {
  provenance: Provenance;
  /** Highest UID now in the mailbox. */
  baselineUid(): Promise<number>;
  /** Resolves to null when nothing arrived in time. */
  waitForMail(request: {
    recipient: string;
    subject: string;
    afterUid: number;
    expectedExpiresAt?: string;
    timeoutMs: number;
  }): Promise<JourneyMail | null>;
}

export interface PortalTarget {
  portal: JourneyPortal;
  origin: string;
}

/** What a page says about its own language. The path has no query. */
export interface JourneyPageLanguage {
  path: string;
  lang: string;
  title: string;
}

/** One browser context on one portal. Methods act once and never retry. */
export interface PortalSession {
  acceptInvitation(input: {
    url: string;
    email: string;
    password: string;
    /** Runs on the usable form, before anything is typed or sent. */
    onFormReady?: (form: {
      status: number | null;
      submitText: string;
    }) => Promise<void>;
  }): Promise<{ acceptStatus: number; loginStatus: number }>;
  pageLanguage(): Promise<JourneyPageLanguage>;
  /** Follows the signed-out landing page to /login. */
  openLoginFromGate(): Promise<number | null>;
  login(input: {
    email: string;
    password: string;
    totpCode?: string;
  }): Promise<number>;
  beginTotpEnrollment(): Promise<{
    status: number;
    secret: string;
    otpauthUri: string;
  }>;
  confirmTotpEnrollment(
    code: string,
  ): Promise<{ status: number; recoveryCodes: string[] }>;
  /** The server's own record of how the current session signed in. */
  currentAuthMethods(): Promise<string[]>;
  signOutAllDevices(): Promise<{
    authMethods: string[];
    logoutStatus: number;
    /** Status of the session list when the old cookies are used again. */
    replayedSessionStatus: number;
  }>;
  requestPasswordReset(email: string): Promise<number>;
  confirmPasswordReset(url: string, newPassword: string): Promise<number>;
  /** Must hide inputs, images, addresses and the records of a signed-in page. */
  saveRedactedScreenshot(path: string): Promise<void>;
  close(): Promise<void>;
}

export interface PortalBrowser {
  provenance: Provenance;
  open(target: PortalTarget): Promise<PortalSession>;
}

export type TotpSource =
  | { kind: "programmatic"; clock?: SimulatedTotpNextCodeOptions }
  | {
      kind: "physical_authenticator";
      provenance: Provenance;
      /**
       * Asks the operator for the code their device shows. The secret is not
       * passed, so this source cannot be backed by generated codes.
       */
      readCode(request: {
        portal: JourneyPortal;
        purpose: "enroll" | "login";
      }): Promise<string>;
    };

export interface SharedDevJourneyOptions {
  input: JourneyInput;
  api: JourneyApi;
  deployment: JourneyDeploymentReader;
  mailbox: JourneyMailbox;
  browser: PortalBrowser;
  clock?: JourneyClock;
  totp: TotpSource;
  /** Receives the redacted receipt after every step and at the end. */
  saveReceipt?: (serialized: string) => Promise<void>;
  screenshotDir?: string;
  mailTimeoutMs?: number;
}

// ---------------------------------------------------------------------------
// Receipt
// ---------------------------------------------------------------------------

export type JourneyFailureCode =
  | "deployment_unreadable"
  | "deployment_mismatch"
  | "recipient_not_authorized"
  | "step_up_failed"
  | "invitation_request_failed"
  | "invitation_not_delivered"
  | "mailbox_unavailable"
  | "mail_timeout"
  | "mail_stale"
  | "mail_recipient_mismatch"
  | "mail_subject_mismatch"
  | "mail_link_unexpected"
  | "invitation_accept_failed"
  | "page_not_english"
  | "login_failed"
  | "second_factor_not_enforced"
  | "replaced_password_accepted"
  | "totp_enrollment_failed"
  | "recovery_code_sign_in_failed"
  | "session_auth_method_mismatch"
  | "logout_failed"
  | "session_alive_after_logout"
  | "reset_request_failed"
  | "reset_confirm_failed"
  | "screenshot_failed"
  | "unexpected_error";

export interface JourneyStepReceipt {
  step: string;
  path: string;
  status: number | null;
  outcome: string;
  /** Null for the steps whose page shows a TOTP secret or recovery codes. */
  screenshot: string | null;
  totpSource?: string;
  /** Agency only: the page's language, which a masked screenshot cannot show. */
  page?: JourneyPageLanguage & { submitText?: string };
}

export type PortalInvitationModel =
  | {
      kind: "direct_invitation";
      sharedWithPortal: null;
      hasSeparateInvitationUrl: true;
      passwordResetEmailPortal: string;
    }
  | {
      kind: "shared_invitation";
      sharedWithPortal: "tenant-console-web";
      hasSeparateInvitationUrl: false;
      passwordResetEmailPortal: "tenant-console-web";
    };

export interface PortalReceipt extends JourneyDeployment {
  portal: string;
  realm: JourneyRealm;
  invitationModel: PortalInvitationModel;
  observedSha: string | null;
  observedRevision: string | null;
  status: "not_run" | "passed" | "failed";
  /** Status is the HTTP status when a response caused the stop. */
  failure: {
    after: string | null;
    code: JourneyFailureCode;
    status: number | null;
  } | null;
  notRunReason:
    | "deployment_check_failed"
    | "shared_tenant_account_not_ready"
    | null;
  steps: JourneyStepReceipt[];
}

export interface CleanupReceipt {
  account: string;
  /**
   * `not_created`: this run made no member. `unknown`: the invitation request
   * had no usable answer, or the address already had a member.
   */
  member: "not_created" | "disabled" | "still_active" | "unknown";
  /**
   * `not_attempted`: a sign-in had failed or had no answer, and another try
   * could lock the account.
   */
  totp: "not_enrolled" | "removed" | "still_enrolled" | "not_attempted";
  /** False means the next run needs a new alias for this account. */
  reusable: boolean;
}

export interface JourneyReceipt {
  schema: "shared-dev-password-journey/v1";
  sourceTaskId: "PWD-LOGIN-012";
  phase: "running" | "completed";
  /** Never an acceptance decision; PWD-LOGIN-012 makes that one. */
  evidenceClass: "offline_test" | "shared_dev_run";
  formalAcceptance: "not_decided_here";
  outcome: "running" | "passed" | "failed";
  generatedAt: string;
  totpSource: {
    kind: "programmatic" | "physical_authenticator";
    label: string;
    physicalAuthenticator: boolean;
  };
  api: JourneyDeployment & {
    observedSha: string | null;
    observedRevision: string | null;
    failure: JourneyFailureCode | null;
  };
  portals: PortalReceipt[];
  /** Services read once more at the end; null after an earlier mismatch. */
  runtimeUnchanged: boolean | null;
  cleanup: CleanupReceipt[];
}

class JourneyStop extends Error {
  constructor(
    readonly code: JourneyFailureCode,
    readonly status: number | null = null,
  ) {
    super(code);
  }
}

function requireStep(
  condition: boolean,
  code: JourneyFailureCode,
  status: number | null = null,
): asserts condition {
  if (!condition) throw new JourneyStop(code, status);
}

function describeTotpSource(source: TotpSource): JourneyReceipt["totpSource"] {
  if (source.kind === "programmatic")
    return {
      kind: "programmatic",
      label: SIMULATED_AUTHENTICATOR_DEVICE_LABEL as string,
      physicalAuthenticator: false,
    };
  return source.provenance === "live"
    ? {
        kind: "physical_authenticator",
        label: "physical_authenticator",
        physicalAuthenticator: true,
      }
    : {
        kind: "physical_authenticator",
        label: "test_double_of_physical_authenticator",
        physicalAuthenticator: false,
      };
}

// ---------------------------------------------------------------------------
// Journey
// ---------------------------------------------------------------------------

const INVITATION_SUBJECTS: Record<AccountOwner, string> = {
  tenant: "You're invited to join your DRTS tenant workspace",
  agency: "DRTS regulatory portal invitation",
  fleet: "DRTS Fleet partner portal invitation",
};
const RESET_SUBJECT = "Reset your DRTS password";
const DEFAULT_MAIL_TIMEOUT_MS = 90_000;
const DEFAULT_SCREENSHOT_DIR =
  ".artifacts/agency-portal-business/shared-dev-password-journey";

function newPassword() {
  return `Aa7!${randomBytes(24).toString("base64url")}`;
}

function field(value: unknown, ...keys: string[]): unknown {
  return keys.reduce<unknown>(
    (current, key) =>
      current && typeof current === "object"
        ? (current as Record<string, unknown>)[key]
        : undefined,
    value,
  );
}

/** Test accounts get no real end date; the product's own rules are unchanged. */
const AGENCY_TEST_ACCESS_VALID_TO = "2099-12-31T15:59:59Z";
const TENANT_MEMBER_NAME = "Password journey tenant member";
/**
 * Read-only. The product refuses to disable a tenant's last administrator, so
 * an administrator could stay behind in a tenant that has no other one.
 */
const TENANT_MEMBER_ROLE = "tenant_viewer";

function invitationRequest(
  owner: AccountOwner,
  email: string,
  config: SharedDevJourneyConfig,
): {
  path: string;
  headers: Record<string, string>;
  body: Record<string, unknown>;
} {
  if (owner === "tenant")
    return {
      path: "/api/tenant/users",
      headers: { "x-tenant-id": config.tenantId },
      body: {
        email,
        displayName: TENANT_MEMBER_NAME,
        roleCode: TENANT_MEMBER_ROLE,
      },
    };
  if (owner === "agency")
    return {
      path: `/api/platform-admin/agencies/${config.agencyId}/invitations`,
      headers: {},
      body: {
        email,
        roleCode: "agency_exporter",
        accessValidTo: AGENCY_TEST_ACCESS_VALID_TO,
      },
    };
  return {
    path: `/api/admin/fleet-partners/${config.fleetPartnerId}/invitations`,
    headers: {},
    body: {
      entrySlug: config.fleetEntrySlug,
      email,
      roleCode: "fleet_partner_ops",
    },
  };
}

interface JourneyAccount {
  email: string;
  password: string;
  totpSecret: string;
  recoveryCodes: string[];
  member: "not_created" | "created" | "unknown";
  memberId: string;
  totp: "not_enrolled" | "enrolled" | "unknown";
  /**
   * False while a sign-in or a password change has no expected answer yet, so
   * it stays false after one that failed. Cleanup then signs in no more.
   */
  signInKnown: boolean;
}

const isSuccess = (status: number) => status >= 200 && status < 300;

/**
 * Runs the four portals in order. Missing or rejected input throws
 * JourneyInputError before any injected part is used. Every later problem is
 * recorded in the receipt and stops that portal; nothing is retried, because
 * repeated failed logins lock the account.
 */
export async function runSharedDevPasswordJourney(
  options: SharedDevJourneyOptions,
): Promise<JourneyReceipt> {
  const config = loadSharedDevJourneyConfig(options.input);
  const { api, browser, deployment, mailbox, totp } = options;
  const nowMs = options.clock?.nowMs ?? (() => Date.now());
  const mailTimeoutMs = options.mailTimeoutMs ?? DEFAULT_MAIL_TIMEOUT_MS;
  const screenshotDir = options.screenshotDir ?? DEFAULT_SCREENSHOT_DIR;
  const authenticator = new SimulatedTotpAuthenticatorDevice();
  const forbidden: string[] = [
    config.mailbox,
    ...Object.values(config.recipients),
  ];
  const totpSource = describeTotpSource(totp);
  const live =
    [api, browser, deployment, mailbox].every(
      (part) => part.provenance === "live",
    ) &&
    options.clock?.provenance !== "test_double" &&
    (totp.kind === "programmatic" || totp.provenance === "live");

  const receipt: JourneyReceipt = {
    schema: "shared-dev-password-journey/v1",
    sourceTaskId: "PWD-LOGIN-012",
    phase: "running",
    evidenceClass: live ? "shared_dev_run" : "offline_test",
    formalAcceptance: "not_decided_here",
    outcome: "running",
    generatedAt: new Date(nowMs()).toISOString(),
    totpSource,
    api: {
      ...config.services.api,
      observedSha: null,
      observedRevision: null,
      failure: null,
    },
    portals: PORTALS.map((portal) => ({
      portal: PORTAL_NAMES[portal],
      realm: REALMS[portal],
      invitationModel:
        portal === "enterprise"
          ? {
              kind: "shared_invitation",
              sharedWithPortal: "tenant-console-web",
              hasSeparateInvitationUrl: false,
              passwordResetEmailPortal: "tenant-console-web",
            }
          : {
              kind: "direct_invitation",
              sharedWithPortal: null,
              hasSeparateInvitationUrl: true,
              passwordResetEmailPortal: PORTAL_NAMES[portal],
            },
      ...config.services[portal],
      observedSha: null,
      observedRevision: null,
      status: "not_run",
      failure: null,
      notRunReason: null,
      steps: [],
    })),
    runtimeUnchanged: null,
    cleanup: [],
  };

  async function publish(): Promise<JourneyReceipt> {
    receipt.generatedAt = new Date(nowMs()).toISOString();
    const redacted = redactHostedJourneySecrets(receipt, forbidden);
    const serialized = JSON.stringify(redacted, null, 2);
    assertNoLeakedSecretsInEvidence(serialized, forbidden);
    await options.saveReceipt?.(`${serialized}\n`);
    return redacted;
  }

  async function checkDeployment(
    service: JourneyService,
    target: { observedSha: string | null; observedRevision: string | null },
  ) {
    const expected = config.services[service];
    const observed = await deployment
      .read(service, expected.origin)
      .catch(() => null);
    requireStep(observed !== null, "deployment_unreadable");
    target.observedSha = observed.sha;
    target.observedRevision = observed.revision;
    requireStep(
      observed.sha === expected.sha && observed.revision === expected.revision,
      "deployment_mismatch",
    );
  }

  /** Returns false, with the reason in the receipt, when the API differs. */
  async function apiIsExpected() {
    try {
      await checkDeployment("api", receipt.api);
      return true;
    } catch (error) {
      receipt.api.failure = stopOf(error).code;
      return false;
    }
  }

  type ApiResponse = Awaited<ReturnType<JourneyApi["send"]>>;

  function requireApiVersion(response: ApiResponse) {
    requireStep(
      response.candidateSha === config.services.api.sha,
      "deployment_mismatch",
      response.status,
    );
  }

  /** Gets the proof for one action, then sends that action. */
  async function sendPrivileged(
    path: string,
    body: unknown,
    options: {
      headers?: Record<string, string>;
      query?: string;
      checkVersion?: false;
      beforeSend?: () => Promise<void> | void;
    } = {},
  ): Promise<ApiResponse> {
    const stepUp = await api.send({
      method: "POST",
      path: "/api/identity/step-up-proofs",
      headers: {},
      body: {
        method: "POST",
        path,
        reason: "PWD-LOGIN-012 shared-dev password journey",
      },
    });
    if (options.checkVersion !== false) requireApiVersion(stepUp);
    const reference = field(stepUp.body, "data", "step_up_reference");
    requireStep(
      stepUp.status === 201 && typeof reference === "string",
      "step_up_failed",
      stepUp.status,
    );
    forbidden.push(reference);
    await options.beforeSend?.();
    return api.send({
      method: "POST",
      path: `${path}${options.query ?? ""}`,
      headers: { ...options.headers, "x-drts-step-up-reference": reference },
      body,
    });
  }

  async function readMail(
    recipient: string,
    subject: string,
    afterUid: number,
    expectedExpiresAt?: string,
  ): Promise<JourneyMail> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const mail = await Promise.race([
      mailbox
        .waitForMail({
          recipient,
          subject,
          afterUid,
          ...(expectedExpiresAt ? { expectedExpiresAt } : {}),
          timeoutMs: mailTimeoutMs,
        })
        .catch((error: unknown) => {
          // Fixed stage name shared by the existing mailbox observers.
          if (field(error, "stage") === "message_not_found_before_deadline")
            return null;
          throw new JourneyStop("mailbox_unavailable");
        }),
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), mailTimeoutMs + 5_000);
      }),
    ]).finally(() => clearTimeout(timer));
    requireStep(mail !== null, "mail_timeout");
    requireStep(mail.uid > afterUid, "mail_stale");
    requireStep(
      mail.recipients.length === 1 &&
        mail.recipients[0]!.toLowerCase() === recipient,
      "mail_recipient_mismatch",
    );
    if (mail.subject !== undefined)
      requireStep(mail.subject === subject, "mail_subject_mismatch");
    return mail;
  }

  async function mailBaseline() {
    return mailbox.baselineUid().catch(() => {
      throw new JourneyStop("mailbox_unavailable");
    });
  }

  function authorizeRecipient(email: string) {
    requireStep(
      isAuthorizedRecipient(email, config.mailbox),
      "recipient_not_authorized",
    );
  }

  function mailLink<T>(extract: () => T): T {
    try {
      return extract();
    } catch {
      throw new JourneyStop("mail_link_unexpected");
    }
  }

  /**
   * A tenant user record outlives the run that made it, and the invitation
   * route refuses an email it already has. Puts the runner's own member back
   * to `invited` and sends a new invitation. Any other person's record, or one
   * that is still active, stops the run.
   */
  async function reinviteTenantMember(account: JourneyAccount) {
    const headers = { "x-tenant-id": config.tenantId };
    const list = await api.send({
      method: "GET",
      path: "/api/tenant/users",
      headers,
      body: undefined,
    });
    requireApiVersion(list);
    const items = field(list.body, "data", "items");
    const user = (Array.isArray(items) ? items : []).find(
      (item) => field(item, "email") === account.email,
    );
    const userId = field(user, "user_id");
    const status = field(user, "status");
    requireStep(
      typeof userId === "string" &&
        /^[A-Za-z0-9_-]+$/.test(userId) &&
        field(user, "display_name") === TENANT_MEMBER_NAME &&
        field(user, "role_code") === TENANT_MEMBER_ROLE &&
        (status === "invited" || status === "suspended"),
      "invitation_request_failed",
      409,
    );
    if (status === "suspended") {
      const reopened = await sendPrivileged(
        `/api/tenant/users/${userId}/role`,
        { roleCode: TENANT_MEMBER_ROLE, status: "invited" },
        { headers },
      );
      requireApiVersion(reopened);
      requireStep(
        isSuccess(reopened.status),
        "invitation_request_failed",
        reopened.status,
      );
    }
    account.member = "created";
    account.memberId = userId;
    const resent = await api.send({
      method: "POST",
      path: `/api/tenant/users/${userId}/invitation/resend`,
      headers,
      body: {},
    });
    requireApiVersion(resent);
    return { status: resent.status, invitation: field(resent.body, "data") };
  }

  async function issueInvitation(
    owner: AccountOwner,
    account: JourneyAccount,
    beforeSend: () => Promise<void>,
  ) {
    const request = invitationRequest(owner, account.email, config);
    const issued = await sendPrivileged(request.path, request.body, {
      headers: request.headers,
      async beforeSend() {
        await beforeSend();
        account.member = "unknown";
      },
    });
    const memberId =
      owner === "tenant"
        ? field(issued.body, "data", "user_id")
        : field(issued.body, "data", "member", "membership_id");
    if (issued.status === 201 && typeof memberId === "string") {
      account.member = "created";
      account.memberId = memberId;
    } else if (
      issued.status >= 400 &&
      issued.status < 500 &&
      // The address already has a member, which this run knows nothing about.
      issued.status !== 409
    ) {
      account.member = "not_created";
    }
    requireApiVersion(issued);
    if (
      owner === "tenant" &&
      issued.status === 409 &&
      field(issued.body, "error", "code") === "TENANT_USER_EXISTS"
    )
      return reinviteTenantMember(account);
    return {
      status: issued.status,
      invitation: field(issued.body, "data", "invitation"),
    };
  }

  async function invite(owner: AccountOwner, account: JourneyAccount) {
    const { email } = account;
    authorizeRecipient(email);
    let afterUid = 0;
    const issued = await issueInvitation(owner, account, async () => {
      afterUid = await mailBaseline();
    });
    requireStep(
      isSuccess(issued.status),
      "invitation_request_failed",
      issued.status,
    );
    const { invitation } = issued;
    requireStep(
      field(invitation, "delivery_status") === "delivered",
      "invitation_not_delivered",
      issued.status,
    );
    const expectedExpiresAt = field(invitation, "expires_at");
    const expectedExpiresAtStr =
      typeof expectedExpiresAt === "string" ? expectedExpiresAt : undefined;
    const mail = await readMail(
      email,
      INVITATION_SUBJECTS[owner],
      afterUid,
      expectedExpiresAtStr,
    );
    // A late mail from an earlier invitation also has a new UID; only the
    // expiry ties this one to the invitation just issued.
    const mailExpiry = /^This invitation expires at (\S+)\.\r?$/m.exec(
      mail.body,
    )?.[1];
    const mailExpiryMs = mailExpiry ? Date.parse(mailExpiry) : NaN;
    const expectedExpiryMs = expectedExpiresAtStr
      ? Date.parse(expectedExpiresAtStr)
      : NaN;
    requireStep(
      Number.isFinite(mailExpiryMs) &&
        Number.isFinite(expectedExpiryMs) &&
        mailExpiryMs === expectedExpiryMs,
      "mail_stale",
    );
    const link = mailLink(() =>
      extractInvitationLink(
        mail.body,
        `${config.services[owner].origin}/invite`,
      ),
    );
    forbidden.push(link.acceptUrl, link.rawTokenForNavigationOnly);
    return { url: link.acceptUrl, status: issued.status };
  }

  async function runPortal(
    portal: JourneyPortal,
    row: PortalReceipt,
    account: JourneyAccount,
  ) {
    const { origin } = config.services[portal];
    const number = PORTALS.indexOf(portal) + 1;
    const session = await browser.open({ portal, origin });

    async function record(
      letter: string,
      path: string,
      status: number | null,
      outcome: string,
      extra: {
        screenshot?: false;
        totp?: true;
        page?: JourneyStepReceipt["page"];
      } = {},
    ) {
      const step = `${number}${letter}`;
      let screenshot: string | null = null;
      if (extra.screenshot !== false) {
        screenshot = `${screenshotDir}/${step}.png`;
        await session.saveRedactedScreenshot(screenshot).catch(() => {
          throw new JourneyStop("screenshot_failed");
        });
      }
      row.steps.push({
        step,
        path,
        status,
        outcome,
        screenshot,
        ...(extra.totp ? { totpSource: totpSource.label } : {}),
        ...(extra.page ? { page: extra.page } : {}),
      });
      await publish();
    }

    async function englishPage(submitText?: string) {
      const page = {
        ...(await session.pageLanguage()),
        ...(submitText === undefined ? {} : { submitText }),
      };
      requireStep(isEnglishPage(page), "page_not_english");
      return page;
    }

    async function totpCode(purpose: "enroll" | "login") {
      if (totp.kind === "programmatic")
        return (
          await authenticator.nextCode(
            account.totpSecret,
            totp.clock ?? options.clock,
          )
        ).code;
      return totp.readCode({ portal, purpose });
    }

    /** One submission. An unexpected answer ends this portal. */
    async function login(
      password: string,
      code: string | undefined,
      expected: 200 | 401,
      acceptedAnyway: JourneyFailureCode = "login_failed",
    ) {
      account.signInKnown = false;
      const status = await session.login({
        email: account.email,
        password,
        ...(code === undefined ? {} : { totpCode: code }),
      });
      requireStep(
        status === expected,
        status === 200 ? acceptedAnyway : "login_failed",
        status,
      );
      account.signInKnown = true;
    }

    async function signOut(letter: string, secondFactor: boolean) {
      const result = await session.signOutAllDevices();
      requireStep(
        result.authMethods.includes("otp") === secondFactor,
        "session_auth_method_mismatch",
      );
      requireStep(
        result.logoutStatus === 200,
        "logout_failed",
        result.logoutStatus,
      );
      requireStep(
        result.replayedSessionStatus === 401,
        "session_alive_after_logout",
        result.replayedSessionStatus,
      );
      await record(
        letter,
        "/account/security",
        result.logoutStatus,
        "session_inventory_verified_and_signed_out",
      );
    }

    async function resetAndSignIn(resetLetter: string, reloginLetter: string) {
      const replaced = account.password;
      const next = newPassword();
      forbidden.push(next);
      authorizeRecipient(account.email);
      const afterUid = await mailBaseline();
      const requestStatus = await session.requestPasswordReset(account.email);
      requireStep(
        requestStatus >= 200 && requestStatus < 300,
        "reset_request_failed",
        requestStatus,
      );
      const mail = await readMail(account.email, RESET_SUBJECT, afterUid);
      // Enterprise resets the shared member on the tenant portal.
      const resetOrigin =
        config.services[portal === "enterprise" ? "tenant" : portal].origin;
      const target = mailLink(() =>
        extractPasswordResetTarget(mail.body, resetOrigin),
      );
      forbidden.push(target.resetUrl, target.rawTokenForNavigationOnly);
      account.signInKnown = false;
      const confirmStatus = await session.confirmPasswordReset(
        target.resetUrl,
        next,
      );
      requireStep(
        confirmStatus >= 200 && confirmStatus < 300,
        "reset_confirm_failed",
        confirmStatus,
      );
      account.password = next;
      account.signInKnown = true;
      await record(
        resetLetter,
        "/reset-password?token=[REDACTED_TOKEN]",
        confirmStatus,
        portal === "enterprise"
          ? "shared_tenant_password_reset_confirmed_on_tenant_portal"
          : "password_reset_confirmed",
      );

      // The same code signs in with the new password below, so only the
      // replaced password can be the reason for the first answer.
      const code = await totpCode("login");
      await login(replaced, code, 401, "replaced_password_accepted");
      await record(
        `${resetLetter}2`,
        "/login",
        401,
        "replaced_password_rejected_with_a_valid_code",
        { totp: true },
      );
      await login(next, code, 200);
      // A reset that dropped the second factor would also return 200 above.
      requireStep(
        (await session.currentAuthMethods()).includes("otp"),
        "session_auth_method_mismatch",
      );
      await record(
        reloginLetter,
        "/login",
        200,
        "reauthenticated_with_new_password_and_totp",
        { totp: true },
      );
    }

    async function enrollTotp(letter: string, outcome: string) {
      account.totp = "unknown";
      const enrollment = await session.beginTotpEnrollment();
      forbidden.push(enrollment.secret, enrollment.otpauthUri);
      requireStep(
        enrollment.status >= 200 && enrollment.status < 300,
        "totp_enrollment_failed",
        enrollment.status,
      );
      account.totpSecret = enrollment.secret;
      const confirmed = await session.confirmTotpEnrollment(
        await totpCode("enroll"),
      );
      forbidden.push(...confirmed.recoveryCodes);
      requireStep(
        confirmed.status >= 200 &&
          confirmed.status < 300 &&
          confirmed.recoveryCodes.length === 10,
        "totp_enrollment_failed",
        confirmed.status,
      );
      account.recoveryCodes = confirmed.recoveryCodes;
      account.totp = "enrolled";
      await record(
        letter,
        "/account/security/totp",
        confirmed.status,
        outcome,
        {
          screenshot: false,
          totp: true,
        },
      );
    }

    /**
     * Enterprise shares the tenant member, whose TOTP was enrolled on the
     * tenant portal. Drops it with a recovery code, so that Enterprise's own
     * setup page is what enrolls the next one.
     */
    async function enrollOnEnterprise() {
      await signOut("f", true);
      const removed = await removeTotp("tenant", account);
      if (removed !== "removed") {
        account.signInKnown = false;
        throw new JourneyStop("recovery_code_sign_in_failed");
      }
      account.totp = "not_enrolled";
      account.totpSecret = "";
      account.recoveryCodes = [];
      await login(account.password, undefined, 200);
      await record(
        "g",
        "/login",
        200,
        "password_only_login_after_recovery_code_removed_the_tenant_totp",
      );
      await enrollTotp(
        "h",
        "totp_enrolled_on_enterprise_page_and_recovery_codes_issued",
      );
      await signOut("i", false);
      await login(
        account.password,
        undefined,
        401,
        "second_factor_not_enforced",
      );
      await record("i2", "/login", 401, "enrolled_second_factor_is_required");
      await login(account.password, await totpCode("login"), 200);
      requireStep(
        (await session.currentAuthMethods()).includes("otp"),
        "session_auth_method_mismatch",
      );
      await record(
        "j",
        "/login",
        200,
        "password_and_enterprise_enrolled_totp_login",
        { totp: true },
      );
    }

    try {
      if (portal === "enterprise") {
        await record(
          "a",
          "/ -> /login",
          await session.openLoginFromGate(),
          "auth_required_gate_navigated_to_login",
        );
        await login(account.password, await totpCode("login"), 200);
        await record(
          "b",
          "/login",
          200,
          "shared_tenant_member_password_and_totp_login",
          { totp: true },
        );
        await signOut("c", true);
        await resetAndSignIn("d", "e");
        await enrollOnEnterprise();
        return;
      }

      const invitation = await invite(portal, account);
      await record(
        "_invite",
        "/invite?token=[REDACTED_TOKEN]",
        invitation.status,
        "invitation_issued_and_new_mail_received",
        { screenshot: false },
      );
      const accepted = await session.acceptInvitation({
        url: invitation.url,
        email: account.email,
        password: account.password,
        ...(ENGLISH_PORTALS.has(portal)
          ? {
              onFormReady: async ({ status, submitText }) =>
                record(
                  "_page",
                  "/invite?token=[REDACTED_TOKEN]",
                  status,
                  "invitation_page_shown_in_english",
                  { page: await englishPage(submitText) },
                ),
            }
          : {}),
      });
      requireStep(
        accepted.acceptStatus >= 200 && accepted.acceptStatus < 300,
        "invitation_accept_failed",
        accepted.acceptStatus,
      );
      await record(
        "a",
        "/invite?token=[REDACTED_TOKEN]",
        accepted.acceptStatus,
        "invitation_accepted_and_password_persisted",
        { screenshot: false },
      );
      requireStep(
        accepted.loginStatus === 200,
        "login_failed",
        accepted.loginStatus,
      );
      account.signInKnown = true;
      await record(
        "b",
        "/login",
        200,
        "initial_password_login",
        ENGLISH_PORTALS.has(portal) ? { page: await englishPage() } : {},
      );

      await enrollTotp(
        "c",
        "totp_enrolled_confirmed_and_recovery_codes_issued",
      );

      await signOut("d", false);
      await login(
        account.password,
        undefined,
        401,
        "second_factor_not_enforced",
      );
      await record("d2", "/login", 401, "enrolled_second_factor_is_required");
      await login(account.password, await totpCode("login"), 200);
      await record("e", "/login", 200, "password_and_totp_login", {
        totp: true,
      });
      await signOut("e2", true);
      await resetAndSignIn("f", "g");
    } finally {
      await session.close().catch(() => undefined);
    }
  }

  /** Signs in once with a recovery code: the product then drops the TOTP. */
  async function removeTotp(
    owner: AccountOwner,
    account: JourneyAccount,
  ): Promise<CleanupReceipt["totp"]> {
    if (account.totp === "not_enrolled") return "not_enrolled";
    const [recoveryCode] = account.recoveryCodes;
    if (account.totp !== "enrolled" || !account.signInKnown || !recoveryCode)
      return "not_attempted";
    const scope = {
      tenant: { tenantId: config.tenantId },
      agency: { agencyId: config.agencyId },
      fleet: { partnerId: config.fleetPartnerId },
    }[owner];
    const response = await api
      .send({
        method: "POST",
        path: `/api/auth/${REALMS[owner]}/password-login`,
        headers: {},
        body: {
          email: account.email,
          password: account.password,
          ...scope,
          recoveryCode,
        },
        anonymous: true,
      })
      .catch(() => null);
    return response && isSuccess(response.status)
      ? "removed"
      : "still_enrolled";
  }

  async function disableMember(
    owner: AccountOwner,
    account: JourneyAccount,
  ): Promise<CleanupReceipt["member"]> {
    if (account.member !== "created") return account.member;
    const [path, body, headers, query, disabledStatus] = {
      tenant: [
        `/api/tenant/users/${account.memberId}/role`,
        { roleCode: TENANT_MEMBER_ROLE, status: "suspended" },
        { "x-tenant-id": config.tenantId },
        "",
        "suspended",
      ] as const,
      agency: [
        `/api/platform-admin/agencies/${config.agencyId}/members/${account.memberId}/deactivate`,
        {},
        {},
        "",
        "disabled",
      ] as const,
      fleet: [
        `/api/admin/fleet-partners/${config.fleetPartnerId}/members/${account.memberId}/deactivate`,
        {},
        {},
        `?entrySlug=${config.fleetEntrySlug}`,
        "disabled",
      ] as const,
    }[owner];
    // Still needed when the deployment changed during the run.
    const response = await sendPrivileged(path, body, {
      headers,
      query,
      checkVersion: false,
    }).catch(() => null);
    return response &&
      isSuccess(response.status) &&
      field(response.body, "data", "status") === disabledStatus
      ? "disabled"
      : "still_active";
  }

  async function cleanUp(owner: AccountOwner) {
    const account = accounts[owner];
    const totpState = await removeTotp(owner, account);
    const member = await disableMember(owner, account);
    receipt.cleanup.push({
      account: owner,
      member,
      totp: totpState,
      reusable:
        (member === "disabled" || member === "not_created") &&
        (totpState === "removed" || totpState === "not_enrolled"),
    });
  }

  async function readRuntimeAgain() {
    for (const service of SERVICES) {
      const expected = config.services[service];
      const observed = await deployment
        .read(service, expected.origin)
        .catch(() => null);
      if (
        observed?.sha !== expected.sha ||
        observed.revision !== expected.revision
      )
        return false;
    }
    return true;
  }

  // Check every deployment before the browser opens or a mail is sent.
  let deploymentsMatch = await apiIsExpected();
  for (const [index, portal] of PORTALS.entries()) {
    const row = receipt.portals[index]!;
    try {
      await checkDeployment(portal, row);
    } catch (error) {
      deploymentsMatch = false;
      row.status = "failed";
      row.failure = { after: null, code: stopOf(error).code, status: null };
    }
  }

  const accounts = {} as Record<AccountOwner, JourneyAccount>;
  for (const owner of ACCOUNT_OWNERS) {
    accounts[owner] = {
      email: config.recipients[owner],
      password: newPassword(),
      totpSecret: "",
      recoveryCodes: [],
      member: "not_created",
      memberId: "",
      totp: "not_enrolled",
      signInKnown: false,
    };
    forbidden.push(accounts[owner].password);
  }

  for (const [index, portal] of PORTALS.entries()) {
    const row = receipt.portals[index]!;
    if (!deploymentsMatch) {
      if (row.status === "not_run")
        row.notRunReason = "deployment_check_failed";
      continue;
    }
    if (portal === "enterprise" && receipt.portals[0]!.status !== "passed") {
      // Its member and password are the tenant's; do not guess at a login.
      row.notRunReason = "shared_tenant_account_not_ready";
      continue;
    }
    if (index > 0 && !(await apiIsExpected())) {
      deploymentsMatch = false;
      row.notRunReason = "deployment_check_failed";
      await publish();
      continue;
    }
    try {
      if (index > 0) await checkDeployment(portal, row);
      await runPortal(
        portal,
        row,
        accounts[portal === "enterprise" ? "tenant" : portal],
      );
      // A rollout during the steps means they did not all test this revision.
      await checkDeployment(portal, row);
      if (!(await apiIsExpected()))
        throw new JourneyStop(receipt.api.failure ?? "deployment_mismatch");
      row.status = "passed";
    } catch (error) {
      const stop = stopOf(error);
      row.status = "failed";
      row.failure = {
        after: row.steps.at(-1)?.step ?? null,
        code: stop.code,
        status: stop.status,
      };
      if (
        stop.code === "deployment_mismatch" ||
        stop.code === "deployment_unreadable"
      )
        deploymentsMatch = false;
    }
    await publish();
  }

  for (const owner of ACCOUNT_OWNERS) await cleanUp(owner);
  // A portal is read again only after its own steps; one tested early could
  // have changed since.
  if (deploymentsMatch) {
    receipt.runtimeUnchanged = await readRuntimeAgain();
    deploymentsMatch = receipt.runtimeUnchanged;
  }

  receipt.phase = "completed";
  receipt.outcome =
    deploymentsMatch && receipt.portals.every((row) => row.status === "passed")
      ? "passed"
      : "failed";
  return publish();
}

/**
 * The caller opens these portals in English. Tenant, Enterprise and Fleet keep
 * their default language, so one run covers both.
 */
export const ENGLISH_PORTALS: ReadonlySet<JourneyPortal> = new Set(["agency"]);

const isEnglishText = (text: string) =>
  /[A-Za-z]/.test(text) && !/\p{Script=Han}/u.test(text);

function isEnglishPage(page: NonNullable<JourneyStepReceipt["page"]>) {
  return (
    page.lang === "en" &&
    isEnglishText(page.title) &&
    (page.submitText === undefined || isEnglishText(page.submitText))
  );
}

/** Drops foreign error text: Playwright messages quote URLs and filled values. */
function stopOf(error: unknown): JourneyStop {
  return error instanceof JourneyStop
    ? error
    : new JourneyStop("unexpected_error");
}

// ---------------------------------------------------------------------------
// Playwright implementation of the injected browser
// ---------------------------------------------------------------------------

type ContextStorage = Awaited<ReturnType<BrowserContext["storageState"]>>;

/**
 * `openContext` lets the caller attach the Cloud Run invoker header to the
 * portal origins with context.route, as shared-dev-trip-record.mjs does; the
 * Enterprise context also opens the tenant portal, for the password reset. All
 * requests below go through a page, so that route covers them.
 */
export function createPlaywrightPortalBrowser(options: {
  browser: Browser;
  provenance: Provenance;
  openContext?: (
    target: PortalTarget,
    storageState?: ContextStorage,
  ) => Promise<BrowserContext>;
}): PortalBrowser {
  const openContext =
    options.openContext ??
    ((_target: PortalTarget, storageState?: ContextStorage) =>
      options.browser.newContext(storageState ? { storageState } : {}));
  return {
    provenance: options.provenance,
    async open(target) {
      const context = await openContext(target);
      return playwrightSession(await context.newPage(), target, (storage) =>
        openContext(target, storage),
      );
    },
  };
}

const PAGE_TIMEOUT_MS = 60_000;
const SIGNED_OUT_PAGES = [
  "/login",
  "/invite",
  "/forgot-password",
  "/reset-password",
];

/** A click before React owns the control is lost (see the CI spec). */
async function waitForHydrated(control: Locator) {
  const element = await control.elementHandle({ timeout: PAGE_TIMEOUT_MS });
  await control
    .page()
    .waitForFunction(
      (node) =>
        node !== null &&
        Object.keys(node).some(
          (key) =>
            key.startsWith("__reactProps$") || key.startsWith("__reactFiber$"),
        ),
      element,
      { timeout: PAGE_TIMEOUT_MS },
    );
}

function postResponse(page: Page, pathEnd: string) {
  return page.waitForResponse(
    (response) =>
      new URL(response.url()).pathname.endsWith(pathEnd) &&
      response.request().method() === "POST",
    { timeout: PAGE_TIMEOUT_MS },
  );
}

function sessionList(page: Page) {
  return page.evaluate(async () => {
    const response = await fetch("/api/auth/sessions", { cache: "no-store" });
    const body: unknown = await response.json().catch(() => null);
    const rows = (body as { data?: unknown } | null)?.data;
    const current = (Array.isArray(rows) ? rows : []).find(
      (row) => row?.is_current === true,
    );
    return {
      status: response.status,
      authMethods: (current?.auth_methods ?? []) as string[],
    };
  });
}

function playwrightSession(
  page: Page,
  { origin }: PortalTarget,
  openReplayContext: (storage: ContextStorage) => Promise<BrowserContext>,
): PortalSession {
  const open = (path: string) =>
    page.goto(new URL(path, origin).toString(), {
      waitUntil: "networkidle",
      timeout: PAGE_TIMEOUT_MS,
    });
  const leaves = (...paths: string[]) =>
    page.waitForURL(
      (url) => url.origin === origin && !paths.includes(url.pathname),
      { timeout: PAGE_TIMEOUT_MS },
    );

  return {
    async acceptInvitation({ url, email, password, onFormReady }) {
      const response = await open(url);
      const form = page
        .locator("form")
        .filter({ has: page.locator('input[type="email"]') });
      const submit = form.locator('button[type="submit"]');
      await waitForHydrated(submit);
      await onFormReady?.({
        status: response?.status() ?? null,
        submitText: (await submit.innerText()).trim(),
      });
      await form.locator('input[type="email"]').fill(email);
      const passwords = form.locator('input[type="password"]');
      await passwords.nth(0).fill(password);
      await passwords.nth(1).fill(password);
      const login = postResponse(page, "/password-login");
      // Not reached when the invitation itself is refused.
      login.catch(() => undefined);
      const [accepted] = await Promise.all([
        postResponse(page, "/accept-with-password"),
        submit.click(),
      ]);
      if (!accepted.ok())
        return { acceptStatus: accepted.status(), loginStatus: 0 };
      const loginStatus = (await login).status();
      if (loginStatus === 200) await leaves("/login", "/invite");
      return { acceptStatus: accepted.status(), loginStatus };
    },

    async pageLanguage() {
      // Next.js can stream the title after the first paint.
      await page.waitForFunction(
        () => document.title.trim() !== "",
        undefined,
        { timeout: PAGE_TIMEOUT_MS },
      );
      return {
        path: new URL(page.url()).pathname,
        ...(await page.evaluate(() => ({
          lang: document.documentElement.lang,
          title: document.title.trim(),
        }))),
      };
    },

    async openLoginFromGate() {
      const gate = await open("/");
      await page.locator('a[href="/login"]').first().click();
      await page.waitForURL((url) => url.pathname === "/login", {
        timeout: PAGE_TIMEOUT_MS,
      });
      return gate?.status() ?? null;
    },

    async login({ email, password, totpCode }) {
      await open("/login");
      const form = page.locator("form").filter({
        has: page.locator('input[autocomplete="current-password"]'),
      });
      const submit = form.locator('button[type="submit"]');
      await waitForHydrated(submit);
      await form.locator('input[type="email"]').fill(email);
      await form.locator('input[type="password"]').fill(password);
      if (totpCode) {
        const code = form.locator('input[autocomplete="one-time-code"]');
        if ((await code.count()) === 0)
          await form.locator('button[aria-expanded="false"]').click();
        await code.fill(totpCode);
      }
      const [response] = await Promise.all([
        postResponse(page, "/password-login"),
        submit.click(),
      ]);
      if (response.status() === 200) await leaves("/login");
      return response.status();
    },

    async beginTotpEnrollment() {
      await open("/account/security/totp");
      const start = page
        .locator("button")
        .filter({ hasText: /^(開始設定|Start setup)$/i })
        .first();
      await waitForHydrated(start);
      const [response] = await Promise.all([
        postResponse(page, "/mfa/totp/enroll"),
        start.click(),
      ]);
      if (!response.ok())
        return { status: response.status(), secret: "", otpauthUri: "" };
      const manual = page
        .locator("form")
        .filter({ has: page.locator('input[autocomplete="one-time-code"]') })
        .locator("input[readonly]");
      return {
        status: response.status(),
        secret: await manual.nth(0).inputValue(),
        otpauthUri: await manual.nth(1).inputValue(),
      };
    },

    async confirmTotpEnrollment(code) {
      const form = page
        .locator("form")
        .filter({ has: page.locator('input[autocomplete="one-time-code"]') });
      await form.locator('input[autocomplete="one-time-code"]').fill(code);
      const [response] = await Promise.all([
        postResponse(page, "/mfa/totp/confirm"),
        form.locator('button[type="submit"]').click(),
      ]);
      if (!response.ok())
        return { status: response.status(), recoveryCodes: [] };
      const codes = page
        .getByRole("heading", {
          name: /請保存您的復原碼|Save your recovery codes/i,
        })
        .locator("..")
        .getByRole("listitem");
      await codes.nth(9).waitFor({ timeout: PAGE_TIMEOUT_MS });
      return {
        status: response.status(),
        recoveryCodes: await codes.allTextContents(),
      };
    },

    async currentAuthMethods() {
      return (await sessionList(page)).authMethods;
    },

    async signOutAllDevices() {
      await open("/account/security");
      const { authMethods } = await sessionList(page);
      // Sign-out clears this page's cookies, which says nothing about the
      // session on the server, so ask again with the cookies kept elsewhere.
      const replay = await openReplayContext(
        await page.context().storageState(),
      );
      try {
        const replayPage = await replay.newPage();
        await replayPage.goto(`${origin}/account/security`, {
          waitUntil: "networkidle",
          timeout: PAGE_TIMEOUT_MS,
        });
        if ((await sessionList(replayPage)).status !== 200)
          throw new Error("The copied session was not signed in.");
        const signOut = page
          .locator("button")
          .filter({ hasText: /^(登出所有裝置|Sign out of all devices)$/i })
          .first();
        await waitForHydrated(signOut);
        const [response] = await Promise.all([
          postResponse(page, "/api/auth/logout-all"),
          signOut.click(),
        ]);
        if (response.status() === 200)
          // The page reloads itself and is sent to /login; a goto issued
          // before that lands is aborted.
          await page.waitForURL((url) => url.pathname === "/login", {
            timeout: PAGE_TIMEOUT_MS,
          });
        return {
          authMethods,
          logoutStatus: response.status(),
          replayedSessionStatus: (await sessionList(replayPage)).status,
        };
      } finally {
        await replay.close();
      }
    },

    async requestPasswordReset(email) {
      await open("/forgot-password");
      const submit = page.locator('button[type="submit"]');
      await waitForHydrated(submit);
      await page.locator('input[type="email"]').fill(email);
      const [response] = await Promise.all([
        postResponse(page, "/password-reset/request"),
        submit.click(),
      ]);
      if (response.ok())
        await page
          .locator('[role="status"]')
          .first()
          .waitFor({ timeout: PAGE_TIMEOUT_MS });
      return response.status();
    },

    async confirmPasswordReset(url, newPassword) {
      // Enterprise mail leads to the tenant portal, so this is a full URL.
      await open(url);
      const submit = page.locator('button[type="submit"]');
      await waitForHydrated(submit);
      const passwords = page.locator('input[type="password"]');
      await passwords.nth(0).fill(newPassword);
      await passwords.nth(1).fill(newPassword);
      const [response] = await Promise.all([
        postResponse(page, "/password-reset/confirm"),
        submit.click(),
      ]);
      if (response.ok())
        await page
          .locator('[role="status"]')
          .first()
          .waitFor({ timeout: PAGE_TIMEOUT_MS });
      return response.status();
    },

    async saveRedactedScreenshot(path) {
      // The page after a sign-in shows shared-dev orders, trips and drivers.
      // Keep its frame, which is what proves the sign-in, and hide the rest.
      const records = page.locator("main");
      const signedIn = !SIGNED_OUT_PAGES.includes(new URL(page.url()).pathname);
      if (signedIn) await records.first().waitFor({ timeout: PAGE_TIMEOUT_MS });
      await page.screenshot({
        path,
        mask: [
          page.locator("input, textarea, img, svg, canvas, code, pre"),
          ...(signedIn ? [records] : []),
          page.getByText(/[^\s@]+@[^\s@]+/),
        ],
      });
    },

    async close() {
      await page.context().close();
    },
  };
}
