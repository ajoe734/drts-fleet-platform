/**
 * Finds the invoice, placard and report that the live acceptance cases use.
 *
 * It reads the three product lists the cases already read, with the same
 * origins and headers. The cases need download links that have really expired,
 * so this keeps the links the product signed and waits until their own expiry
 * has passed. It never signs or changes a link and holds no signing secret.
 *
 * Both lists replace a link only when they are read after it expired
 * (`ensureTenantInvoiceArtifact`, `ensurePlacardArtifact`). Each list is
 * therefore read once, before the wait, and never again.
 */
import { appendFileSync } from "node:fs";
import { resolve } from "node:path";
import { setTimeout as sleepFor } from "node:timers/promises";
import { fileURLToPath } from "node:url";

import * as runner from "./live-document-runner.ts";

// tsx loads the .ts file as CommonJS, so its exports are on `default`; vitest
// provides them directly.
const { getGoogleIdToken, TENANT_SESSION_ENV_KEY } = runner.default ?? runner;

/**
 * Longest wait for the links to expire. The product signs them for 15 minutes;
 * the workflow's `timeout-minutes` allows for this value.
 */
export const MAX_WAIT_MS = 20 * 60_000;

/** Added to the expiry, in case this machine's clock is ahead of the API's. */
export const EXPIRY_MARGIN_MS = 30_000;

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

/** One GET of one product list. Messages say which service answered. */
async function readList({ service, origin, path, cookie }, fetchImpl) {
  const idToken = await getGoogleIdToken(origin);
  const response = await fetchImpl(`${origin}${path}`, {
    headers: {
      ...(cookie ? { cookie } : {}),
      ...(idToken ? { authorization: `Bearer ${idToken}` } : {}),
    },
    redirect: "manual",
    signal: AbortSignal.timeout(60_000),
  }).catch((error) => {
    // Only the kind of failure: the message can repeat a request header.
    throw new Error(
      `${service} could not be reached: ${error.cause?.code ?? error.name}.`,
    );
  });
  const body = await response.json().catch(() => null);
  // The rest of an error body is untrusted here and may repeat a credential.
  const code = body?.error?.code ?? body?.error;
  const reason = /^[A-Z0-9_]{1,80}$/.test(code)
    ? `HTTP ${response.status} (${code})`
    : `HTTP ${response.status}`;
  if (response.status === 401 || response.status === 403)
    throw new Error(`${service} refused this run's identity: ${reason}.`);
  if (response.status !== 200)
    throw new Error(`${service} did not return the list: ${reason}.`);

  const served = response.headers.get("x-drts-candidate-sha") ?? "";
  if (served !== process.env.CANDIDATE_SHA)
    throw new Error(
      `${service} runs version ${/^([0-9a-f]{40}|unconfigured)$/.test(served) ? served : "(not reported)"}, not the candidate ${process.env.CANDIDATE_SHA}.`,
    );
  if (!Array.isArray(body?.data?.items))
    throw new Error(`${service} returned something that is not a list.`);
  return body.data.items;
}

async function findInvoice(fetchImpl) {
  const items = await readList(
    {
      service: "Tenant console (invoice list)",
      origin: process.env.SR_LIVE_DOC_LIVE_TENANT_CONSOLE_ORIGIN,
      path: "/control-plane-proxy/tenant/invoices",
      cookie: `drts_tenant_session=${process.env[TENANT_SESSION_ENV_KEY]}`,
    },
    fetchImpl,
  );
  const invoice = items.find(
    (item) =>
      item.artifact_url && item.artifact_download_metadata?.manifest_hash,
  );
  if (!invoice)
    throw new Error(
      `Missing: a tenant invoice with a manifest hash and a download link (${items.length} listed).`,
    );
  return {
    label: `Invoice ${invoice.invoice_id}`,
    kind: "tenant-invoice",
    subjectId: invoice.invoice_id,
    link: invoice.artifact_url,
    metadata: invoice.artifact_download_metadata,
  };
}

async function findPlacard(fetchImpl) {
  const items = await readList(
    {
      service: "Platform admin console (placard list)",
      origin: process.env.SR_LIVE_DOC_LIVE_PLATFORM_ADMIN_ORIGIN,
      path: "/control-plane-proxy/platform-admin/placards",
    },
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

async function findReport(fetchImpl) {
  const items = await readList(
    {
      service: "Platform admin console (report list)",
      origin: process.env.SR_LIVE_DOC_LIVE_PLATFORM_ADMIN_ORIGIN,
      path: "/control-plane-proxy/reports/jobs",
    },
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
      const { label, path, ...signed } = await find(fetchImpl);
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
