/**
 * Finds the invoice, placard and report that the live acceptance cases use.
 *
 * It reads the three product lists the cases already read, with the same
 * origins and headers. The cases need download links that have really expired,
 * so this keeps the links the product signed and waits until their own expiry
 * has passed. It never signs or changes a link and holds no signing secret.
 *
 * Without a usable invoice, and only on the registered shared dev environment,
 * it asks the product to invoice one closed month of the registered test tenant
 * (`makeInvoice`). It never creates trips. Nothing else is written.
 *
 * Both signed lists replace a link only when they are read after it expired
 * (`ensureTenantInvoiceArtifact`, `ensurePlacardArtifact`), so no list is read
 * after the wait.
 */
import { appendFileSync } from "node:fs";
import { resolve } from "node:path";
import { setTimeout as sleepFor } from "node:timers/promises";
import { fileURLToPath } from "node:url";

import * as runner from "./live-document-runner.ts";

// tsx loads the .ts file as CommonJS, so its exports are on `default`; vitest
// provides them directly.
const {
  buildDirectApiSessionHeaders,
  getGoogleIdToken,
  TENANT_ACCEPTANCE_IDENTITY,
  TENANT_SESSION_ENV_KEY,
} = runner.default ?? runner;

/**
 * Longest wait for the links to expire. The product signs them for 15 minutes;
 * the workflow's `timeout-minutes` allows for this value.
 */
export const MAX_WAIT_MS = 20 * 60_000;

/** Added to the expiry, in case this machine's clock is ahead of the API's. */
export const EXPIRY_MARGIN_MS = 30_000;

/** No further month is asked for after this; one request may still be running. */
export const MAX_GENERATE_MS = 2 * 60_000;

const SHARED_DEV_PROJECT_ID = "drts-dev-devcc-20260825";
const CLOSED_MONTHS = 12;

/** The tenant of this run's session; `issue` has checked that session. */
const TENANT_ID = TENANT_ACCEPTANCE_IDENTITY.tenantId;

const REQUIRED_ENV_KEYS = [
  "CANDIDATE_SHA",
  "GITHUB_ENV",
  "SR_LIVE_DOC_LIVE_API_ORIGIN",
  "SR_LIVE_DOC_LIVE_TENANT_CONSOLE_ORIGIN",
  "SR_LIVE_DOC_LIVE_PLATFORM_ADMIN_ORIGIN",
  TENANT_SESSION_ENV_KEY,
];

/**
 * The API serves the product's `/downloads/...` links under `/api`. The local
 * stack passes a path that already has that prefix.
 */
export function resolveSignedLink(link, apiOrigin) {
  return `${apiOrigin}${link.startsWith("/api/") ? "" : "/api"}${link}`;
}

/**
 * Checks that a link is the one its record describes and returns its expiry in
 * milliseconds. Messages name the field that is wrong, never the link.
 */
export function readLinkExpiry({ label, kind, subjectId, link, metadata }) {
  // It goes into a workflow command and GITHUB_ENV: no spaces or line breaks.
  if (typeof link !== "string" || !/^[\x21-\x7e]+$/.test(link))
    throw new Error(`${label} has no usable download link.`);
  const query = new URL(link, "http://link").searchParams;
  const wrong = Object.entries({
    path: link.startsWith(
      `/downloads/${kind}/${encodeURIComponent(subjectId)}?`,
    ),
    manifest_hash:
      Boolean(metadata.manifest_hash) &&
      query.get("manifest_hash") === metadata.manifest_hash,
    expires_at: query.get("expires_at") === metadata.expires_at,
    sig: Boolean(query.get("sig")),
  })
    .filter(([, matches]) => !matches)
    .map(([name]) => name);
  if (wrong.length > 0)
    throw new Error(
      `${label} has a download link that does not match its record: ${wrong.join(", ")}.`,
    );
  // Date.parse alone also accepts values such as "1".
  const expiresAt = /^\d{4}-\d\d-\d\dT[\d:.]+Z$/.test(metadata.expires_at)
    ? Date.parse(metadata.expires_at)
    : NaN;
  if (Number.isNaN(expiresAt))
    throw new Error(`${label} has an expiry time that cannot be read.`);
  return expiresAt;
}

/** Waits until the wall clock reaches `target`, for at most `MAX_WAIT_MS`. */
export async function waitUntil(target, { now, sleep }) {
  let waited = 0;
  for (
    let remaining = target - now();
    remaining > 0;
    remaining = target - now()
  ) {
    if (waited + remaining > MAX_WAIT_MS)
      throw new Error(
        `The links expire too late: ${Math.ceil((waited + remaining) / 1000)} s of waiting needed, ${MAX_WAIT_MS / 1000} s allowed.`,
      );
    await sleep(remaining);
    waited += remaining;
  }
}

/**
 * One request: a GET, or a POST when there is a body. `reason` is safe to print;
 * the status is 0 when there was no answer.
 */
async function send({ origin, path, headers, body }, fetchImpl) {
  const response = await fetchImpl(`${origin}${path}`, {
    ...(body ? { method: "POST", body: JSON.stringify(body) } : {}),
    headers: {
      ...headers,
      ...(body ? { "content-type": "application/json" } : {}),
    },
    redirect: "manual",
    signal: AbortSignal.timeout(60_000),
  }).catch((error) => ({ error }));
  // Only the kind of failure: the message can repeat a request header.
  if (response.error)
    return {
      status: 0,
      reason: response.error.cause?.code ?? response.error.name,
    };
  const answer = await response.json().catch(() => null);
  // The rest of an error body is untrusted here and may repeat a credential.
  const code = answer?.error?.code ?? answer?.error;
  return {
    status: response.status,
    reason: /^[A-Z0-9_]{1,80}$/.test(code)
      ? `HTTP ${response.status} (${code})`
      : `HTTP ${response.status}`,
    served: response.headers.get("x-drts-candidate-sha") ?? "",
    answer,
  };
}

function requireAccess(service, { status, reason }) {
  if (status === 401 || status === 403)
    throw new Error(`${service} refused this run's identity: ${reason}.`);
}

function requireCandidate(service, { served }) {
  if (served !== process.env.CANDIDATE_SHA)
    throw new Error(
      `${service} runs version ${/^([0-9a-f]{40}|unconfigured)$/.test(served) ? served : "(not reported)"}, not the candidate ${process.env.CANDIDATE_SHA}.`,
    );
}

async function readList(target, fetchImpl) {
  const { service } = target;
  const result = await send(target, fetchImpl);
  if (result.status === 0)
    throw new Error(`${service} could not be reached: ${result.reason}.`);
  requireAccess(service, result);
  if (result.status !== 200)
    throw new Error(`${service} did not return the list: ${result.reason}.`);
  requireCandidate(service, result);
  const items = result.answer?.data?.items;
  if (!Array.isArray(items))
    throw new Error(`${service} returned something that is not a list.`);
  return items;
}

/** Cloud Run reads the Google token, and the console reads the cookie. */
async function consoleHeaders(origin, cookie) {
  const idToken = await getGoogleIdToken(origin);
  return {
    ...(cookie ? { cookie } : {}),
    ...(idToken ? { authorization: `Bearer ${idToken}` } : {}),
  };
}

async function readInvoices(target, fetchImpl) {
  const items = await readList(target, fetchImpl);
  if (!items.every((item) => item?.tenant_id === TENANT_ID))
    throw new Error(`${target.service} listed an invoice of another tenant.`);
  return items;
}

/** The list the invoice case reads. */
async function readConsoleInvoices(fetchImpl) {
  const { env } = process;
  const origin = env.SR_LIVE_DOC_LIVE_TENANT_CONSOLE_ORIGIN;
  return readInvoices(
    {
      service: "Tenant console (invoice list)",
      origin,
      path: "/control-plane-proxy/tenant/invoices",
      headers: await consoleHeaders(
        origin,
        `drts_tenant_session=${env[TENANT_SESSION_ENV_KEY]}`,
      ),
    },
    fetchImpl,
  );
}

const isUsableInvoice = (item) =>
  Boolean(
    item.artifact_url && item.artifact_download_metadata?.manifest_hash,
  ) && item.status !== "draft";

/** Whole UTC months, newest first; the current one is still open. */
function closedMonths(now) {
  const date = new Date(now);
  const startOf = (back) =>
    Date.UTC(date.getUTCFullYear(), date.getUTCMonth() - back);
  return Array.from({ length: CLOSED_MONTHS }, (_, index) => ({
    periodStart: new Date(startOf(index + 1)).toISOString(),
    periodEnd: new Date(startOf(index) - 1).toISOString(),
  }));
}

/** An unreadable period counts as overlapping, so it is never billed again. */
const overlaps = (item, { periodStart, periodEnd }) =>
  !(
    Date.parse(item.period_end) < Date.parse(periodStart) ||
    Date.parse(item.period_start) > Date.parse(periodEnd)
  );

/**
 * The product has one code for several refusals, so its text decides. If that
 * text changes, the run stops with the code instead of reporting no trips.
 */
const hasNoEligibleTrips = ({ status, answer }) =>
  status === 400 &&
  answer?.error?.code === "VALIDATION_ERROR" &&
  answer.error.message ===
    "No eligible trips found for the requested billing period.";

/**
 * Has the product invoice the newest closed month that has eligible trips. Each
 * month is asked for at most once, and only a clear "no eligible trips" leads to
 * the next one: the product makes a second invoice when a lost request is sent
 * again to another instance.
 */
async function makeInvoice(missing, { fetchImpl, now, record }) {
  const { env } = process;
  const origin = env.SR_LIVE_DOC_LIVE_API_ORIGIN;
  const unregistered = Object.entries({
    DEV_GCP_PROJECT_ID: [env.DEV_GCP_PROJECT_ID, SHARED_DEV_PROJECT_ID],
    SR_LIVE_DOC_LIVE_API_ORIGIN: [origin, env.DEV_CONTROL_PLANE_API_ORIGIN],
    SR_LIVE_DOC_LIVE_TENANT_CONSOLE_ORIGIN: [
      env.SR_LIVE_DOC_LIVE_TENANT_CONSOLE_ORIGIN,
      env.DEV_TENANT_CONSOLE_ORIGIN,
    ],
  })
    .filter(([, [value, registered]]) => value !== registered)
    .map(([name]) => name);
  if (unregistered.length > 0)
    throw new Error(
      `${missing} None was made, because this is not the registered shared dev environment: ${unregistered.join(", ")}.`,
    );

  const headers = {
    ...buildDirectApiSessionHeaders(
      env[TENANT_SESSION_ENV_KEY],
      await getGoogleIdToken(origin),
    ),
    "x-tenant-id": TENANT_ID,
  };
  // The console reports only its own version. This checks the API's version and
  // the session's tenant before anything is written.
  const listed = await readInvoices(
    {
      service: "API (invoice list)",
      origin,
      path: "/api/tenant/invoices",
      headers,
    },
    fetchImpl,
  );

  const service = "API (invoice generation)";
  const withoutTrips = [];
  const deadline = now() + MAX_GENERATE_MS;
  for (const period of closedMonths(now())) {
    if (listed.some((item) => overlaps(item, period))) continue;
    if (now() > deadline)
      throw new Error(
        `Asking for a tenant invoice took longer than ${MAX_GENERATE_MS / 1000} s. Closed months without eligible trips so far: ${withoutTrips.join(", ")}.`,
      );

    const month = period.periodStart.slice(0, 7);
    const result = await send(
      {
        origin,
        path: "/api/tenant/invoices/generate",
        headers,
        body: { tenantId: TENANT_ID, ...period },
      },
      fetchImpl,
    );
    requireAccess(service, result);

    const { status, reason } = result;
    const succeeded = status >= 200 && status < 300;
    const made = succeeded ? result.answer?.data : null;
    const unclear =
      status === 0 || status >= 500 || (succeeded && !made?.invoice_id);
    if (unclear) {
      record(
        `${service} gave an unclear answer for ${month} (${reason}). The list is read instead of asking again.`,
      );
    } else {
      const noTrips = hasNoEligibleTrips(result);
      if (!succeeded && !noTrips)
        throw new Error(
          `${service} did not make an invoice for ${month}: ${reason}.`,
        );
      requireCandidate(service, result);
      if (noTrips) {
        withoutTrips.push(month);
        continue;
      }
      if (
        made.tenant_id !== TENANT_ID ||
        made.period_start !== period.periodStart ||
        made.period_end !== period.periodEnd
      )
        throw new Error(
          `${service} answered ${month} with an invoice of another tenant or period.`,
        );
      record(`Invoice ${made.invoice_id}: made by this run for ${month}.`);
    }

    const invoice = (await readConsoleInvoices(fetchImpl)).find((item) =>
      unclear
        ? item.period_start === period.periodStart &&
          item.period_end === period.periodEnd
        : item.invoice_id === made.invoice_id,
    );
    if (!invoice)
      throw new Error(
        unclear
          ? `No invoice is listed for ${month} after an unclear answer (${reason}). It may still appear, so the request was not sent again.`
          : `Invoice ${made.invoice_id} was made for ${month}, but the tenant console does not list it.`,
      );
    if (unclear)
      record(
        `Invoice ${invoice.invoice_id}: listed for ${month} after the unclear answer.`,
      );
    if (!isUsableInvoice(invoice))
      throw new Error(
        `Invoice ${invoice.invoice_id} was made for ${month}, but it has no manifest hash or download link.`,
      );
    return invoice;
  }
  throw new Error(
    `${missing} None was made: no eligible trips in the closed months asked for (${withoutTrips.join(", ") || "none"}).`,
  );
}

async function findInvoice(context) {
  const items = await readConsoleInvoices(context.fetchImpl);
  const invoice =
    items.find(isUsableInvoice) ??
    (await makeInvoice(
      `Missing: a tenant invoice with a manifest hash and a download link (${items.length} listed).`,
      context,
    ));
  return {
    label: `Invoice ${invoice.invoice_id}`,
    kind: "tenant-invoice",
    subjectId: invoice.invoice_id,
    link: invoice.artifact_url,
    metadata: invoice.artifact_download_metadata,
  };
}

async function readPlatformList(service, path, fetchImpl) {
  const origin = process.env.SR_LIVE_DOC_LIVE_PLATFORM_ADMIN_ORIGIN;
  const headers = await consoleHeaders(origin);
  return readList({ service, origin, path, headers }, fetchImpl);
}

async function findPlacard({ fetchImpl }) {
  const items = await readPlatformList(
    "Platform admin console (placard list)",
    "/control-plane-proxy/platform-admin/placards",
    fetchImpl,
  );
  const placard = items.find((item) => item.download_metadata?.download_url);
  if (!placard)
    throw new Error(
      `Missing: a placard with a download link (${items.length} listed).`,
    );
  return {
    label: `Placard ${placard.placard_version_id}`,
    kind: "placard",
    subjectId: placard.placard_version_id,
    link: placard.download_metadata.download_url,
    metadata: placard.download_metadata,
  };
}

async function findReport({ fetchImpl }) {
  const items = await readPlatformList(
    "Platform admin console (report list)",
    "/control-plane-proxy/reports/jobs",
    fetchImpl,
  );
  // The report case requires both tenant sessions to be refused this report, so
  // one made for a tenant cannot be used.
  const report = items.find(
    (item) =>
      item.status === "completed" &&
      item.rows?.length > 0 &&
      !item.filters?.tenant_id,
  );
  if (!report)
    throw new Error(
      `Missing: a completed report that has rows and is not limited to one tenant (${items.length} listed).`,
    );
  return {
    label: `Report ${report.job_id}`,
    path: `/control-plane-proxy/reports/${encodeURIComponent(report.job_id)}/artifact`,
  };
}

/**
 * Workflow entry point; returns the exit code. The three inputs reach
 * GITHUB_ENV together, after the wait, or not at all.
 */
export async function runDocumentSamples({
  now = Date.now,
  sleep = (ms) => sleepFor(ms),
  fetchImpl = fetch,
} = {}) {
  const { env } = process;
  if (!env.SR_LIVE_DOC_LIVE_TARGET_ORIGIN) {
    console.log("No live_target_origin: document samples are not needed.");
    return 0;
  }

  // Ids, times and error codes only, so these lines are also evidence.
  const record = (line, print = console.log) => {
    print(line);
    if (env.SR_LIVE_DOC_EXECUTION_LOG_PATH)
      appendFileSync(env.SR_LIVE_DOC_EXECUTION_LOG_PATH, `${line}\n`);
  };
  const fail = (problems) => {
    for (const problem of problems)
      record(`::error::${problem}`, console.error);
    return 1;
  };
  // `%` starts an escape sequence in a workflow command.
  const mask = (value) =>
    console.log(`::add-mask::${value.replaceAll("%", "%25")}`);

  const missing = REQUIRED_ENV_KEYS.filter((key) => !env[key]);
  if (missing.length > 0) return fail(missing.map((key) => `Missing: ${key}.`));

  const problems = [];
  const inputs = [];
  let lastExpiry = 0;
  for (const [key, find] of [
    ["SR_LIVE_DOC_LIVE_EXPIRED_INVOICE_PATH", findInvoice],
    ["SR_LIVE_DOC_LIVE_PLACARD_PATH", findPlacard],
    ["SR_LIVE_DOC_LIVE_REPORT_PATH", findReport],
  ]) {
    try {
      const { label, path, ...signed } = await find({
        fetchImpl,
        now,
        record,
      });
      if (path) {
        mask(path);
        record(`${label}: completed, with rows.`);
      } else {
        const expiresAt = readLinkExpiry({ label, ...signed });
        // The signature is also masked alone, so that a re-encoded or
        // shortened form of the link still hides it.
        mask(new URL(signed.link, "http://link").searchParams.get("sig"));
        mask(signed.link);
        record(
          `${label}: product link expires at ${signed.metadata.expires_at}.`,
        );
        lastExpiry = Math.max(lastExpiry, expiresAt);
      }
      inputs.push(`${key}=${path ?? signed.link}\n`);
    } catch (error) {
      problems.push(error.message);
    }
  }
  if (problems.length > 0) return fail(problems);

  try {
    await waitUntil(lastExpiry + EXPIRY_MARGIN_MS, { now, sleep });
  } catch (error) {
    return fail([error.message]);
  }
  record(`Both links had expired by ${new Date(now()).toISOString()}.`);
  appendFileSync(env.GITHUB_ENV, inputs.join(""));
  return 0;
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
)
  process.exitCode = await runDocumentSamples();
