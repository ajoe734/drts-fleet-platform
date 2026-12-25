/**
 * SR-LIVE-INVOICE-MAIL-20261007-DEV-2: this run's settings, invoices, private
 * state files and billing profile.
 *
 * The browser run imports this file. Playwright cannot load a module that uses
 * `import.meta`, nor one that imports such a module, so everything that needs
 * SR-LIVE-MAIL-001's session and mailbox code is in session-bootstrap.ts.
 *
 * Only existing product APIs are used, and every failure is one fixed code:
 * response bodies, addresses and profile values never leave this file. The two
 * original states (billing profile, +approve account) are written to 0600
 * files in the runner's temporary folder before the first change, so the
 * workflow's always-run cleanup can restore them after a crash or a timeout.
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
import { validateTarget } from "../sr-live-mail-001/preflight";
import { normalizeApiResponse } from "../sr-live-map-001/wire-response";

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

export function check(condition: unknown, code: string): asserts condition {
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
export async function must(
  api: FixtureApi,
  path: string,
  code: string,
  init: Parameters<typeof call>[2] = {},
) {
  const { data } = await call(api, path, init);
  check(data && typeof data === "object", code);
  return data;
}

export async function stepUpProof(
  api: FixtureApi,
  actionId: string,
): Promise<string> {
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

// ---------------------------------------------------------------- settings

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

/**
 * Reuses SR-LIVE-MAIL-001's target variables, but the authorization is always
 * this card's own: a mail authorization must never allow invoice mail.
 */
export const asMailEnv = (env: InvoiceMailEnv): InvoiceMailEnv => ({
  ...env,
  DRTS_LIVE_MAIL_TEST_AUTHORIZED: env.DRTS_LIVE_INVOICE_MAIL_TEST_AUTHORIZED,
  DRTS_LIVE_MAIL_STEP_UP_ACTION_ID: "tenant:billing:profile:update",
});

/** validateTarget only accepts the one authorized primary tenant. */
export function invoiceMailTarget(env: InvoiceMailEnv) {
  const { origin, sha } = validateTarget(asMailEnv(env));
  return {
    apiOrigin: origin,
    candidateSha: sha,
    tenantId: env.DRTS_LIVE_MAIL_TEST_TENANT_ID!,
  };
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
export function savePrivateState(
  path: string,
  state: object,
  code: string,
): void {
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

export function readPrivateState<T extends { tenantId: string }>(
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

export const sleep = (ms: number) =>
  new Promise<void>((done) => setTimeout(done, ms));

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
