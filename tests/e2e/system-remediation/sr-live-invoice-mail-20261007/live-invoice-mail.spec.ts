import {
  test,
  expect,
  type APIRequestContext,
  type APIResponse,
  type BrowserContext,
  type Page,
  type Request,
} from "@playwright/test";
import { normalizeApiResponse } from "../sr-live-map-001/wire-response";
import { observeInvoiceMailbox } from "./invoice-mailbox-adapter";
import {
  ARTIFACTS_DIR,
  NON_ALLOWLISTED_RECIPIENT,
  SESSION_KEYS,
  captureBillingProfile,
  fixtureErrorCode,
  invoiceMailTarget,
  listTenantInvoiceIds,
  missingSecondTenantInputs,
  overrideBillingEmail,
  portalOrigin as readPortalOrigin,
  privateStatePath,
  recipientHmac,
} from "./invoice-fixture";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

export function readInvoiceApiResponse(
  response: Pick<APIResponse, "json">,
): ReturnType<APIResponse["json"]> {
  return response.json().then(normalizeApiResponse);
}

type Evidence = ReturnType<typeof newEvidence>;

export function newEvidence(env: Record<string, string | undefined>) {
  return {
    status: "failed",
    candidateSha: env.DRTS_CANDIDATE_SHA || "",
    headSha: env.DRTS_CANDIDATE_SHA || "",
    exitCode: 1,
    unimplementedLiveSurfaces: [] as string[],
    errors: [] as string[],
    httpCalls: [] as Record<string, unknown>[],
    trackedResources: [] as { type: string; id: string }[],
    mailboxEvidence: {} as Record<string, unknown>,
    resendMailboxEvidence: {} as Record<string, unknown>,
    downloadProof: null as Record<string, unknown> | null,
    durableDeliveries: [] as Record<string, unknown>[],
    durableHistoryCount: 0,
    tenantId: "",
    invoiceId: "",
    invoiceData: null as Record<string, unknown> | null,
    billingProfile: {
      captured: false,
      stored_before: null as boolean | null,
      overrides: [] as string[],
    },
    recipientHmac: "",
  };
}

const evidenceData = newEvidence(process.env);

/** Everything the bootstrap step prepared; names only, never values, on error. */
export function readSpecConfig(env: Record<string, string | undefined>) {
  const target = invoiceMailTarget(env);
  const names = {
    sessionToken: SESSION_KEYS.primary,
    readOnlyToken: SESSION_KEYS.readOnly,
    authorizedRecipient: "DRTS_LIVE_INVOICE_MAIL_AUTHORIZED_RECIPIENT",
    invoiceId: "DRTS_LIVE_INVOICE_MAIL_INVOICE_ID",
  };
  const missing = Object.values(names).filter((name) => !env[name]);
  if (missing.length > 0)
    throw new Error(`Bootstrap did not provide: ${missing.join(", ")}`);
  const secondTenant = {
    tenantId: env.DRTS_LIVE_INVOICE_MAIL_SECOND_TENANT_ID?.trim() ?? "",
    token: env[SESSION_KEYS.secondTenant] ?? "",
    invoiceId: env.DRTS_LIVE_INVOICE_MAIL_SECOND_TENANT_INVOICE_ID ?? "",
  };
  return {
    apiOrigin: target.apiOrigin,
    candidateSha: target.candidateSha,
    tenantId: target.tenantId,
    portalOrigin: readPortalOrigin(env),
    sessionToken: env[names.sessionToken]!,
    readOnlyToken: env[names.readOnlyToken]!,
    authorizedRecipient: env[names.authorizedRecipient]!,
    invoiceId: env[names.invoiceId]!,
    billingStatePath: privateStatePath(env, "billing-profile"),
    allowlist: (env.DRTS_LIVE_INVOICE_MAIL_EFFECTIVE_ALLOWLIST ?? "")
      .split(",")
      .map((entry) => entry.trim().toLowerCase())
      .filter(Boolean),
    missingInputs: missingSecondTenantInputs(env, target.tenantId),
    secondTenant: Object.values(secondTenant).every(Boolean)
      ? secondTenant
      : null,
  };
}

export type SpecConfig = ReturnType<typeof readSpecConfig>;

const authorized = (token: string, tenantId: string, key?: string) => ({
  authorization: `Bearer ${token}`,
  "x-tenant-id": tenantId,
  ...(key ? { "idempotency-key": key } : {}),
});

/** Same tenant, same invoice, still listed. Other invoices may exist. */
export async function runInvoiceMailPreflight(
  request: Pick<APIRequestContext, "get" | "post">,
  config: SpecConfig,
  evidence: Evidence,
) {
  const { apiOrigin, sessionToken, tenantId, invoiceId } = config;
  const headers = authorized(sessionToken, tenantId);
  const response = await request.get(
    `${apiOrigin}/api/tenant/invoices/${invoiceId}`,
    { headers },
  );
  evidence.httpCalls.push({
    method: "GET",
    path: `/api/tenant/invoices/${invoiceId}`,
    status: response.status(),
  });
  expect(response.status()).toBe(200);
  const { data } = await readInvoiceApiResponse(response);
  if (data?.tenantId !== tenantId || data?.invoiceId !== invoiceId)
    throw new Error("Selected invoice does not belong to the test tenant");

  const listResponse = await request.get(`${apiOrigin}/api/tenant/invoices`, {
    headers,
  });
  expect(listResponse.status()).toBe(200);
  const items = (await readInvoiceApiResponse(listResponse)).data?.items;
  if (
    !Array.isArray(items) ||
    !items.some((item) => item?.invoiceId === invoiceId)
  )
    throw new Error("Selected invoice is not in the test tenant's own list");

  const missingId = crypto.randomUUID();
  const missing = await request.get(
    `${apiOrigin}/api/tenant/invoices/${missingId}`,
    { headers },
  );
  expect(missing.status()).toBe(404);
  const missingSend = await request.post(
    `${apiOrigin}/api/tenant/invoices/${missingId}/mail`,
    { headers },
  );
  expect(missingSend.status()).toBe(404);
  return data;
}

/** A tenant_viewer: may read this invoice, may not send it. */
export async function runReadOnlyPreflight(
  request: Pick<APIRequestContext, "get">,
  config: SpecConfig,
) {
  const { apiOrigin, readOnlyToken, tenantId, invoiceId } = config;
  const session = await request.get(`${apiOrigin}/api/auth/session`, {
    headers: { authorization: `Bearer ${readOnlyToken}` },
  });
  expect(session.status()).toBe(200);
  const identity = (await readInvoiceApiResponse(session)).data?.identity;
  if (identity?.tenantId !== tenantId)
    throw new Error("Read-only session belongs to another tenant");
  expect(identity.roles).toEqual(["tenant_viewer"]);
  expect(identity.scopes).toContain("tenant:billing:read");
  expect(identity.scopes).not.toContain("tenant:billing:write");
  const invoice = await request.get(
    `${apiOrigin}/api/tenant/invoices/${invoiceId}`,
    { headers: authorized(readOnlyToken, tenantId) },
  );
  expect(invoice.status()).toBe(200);
  const { data } = await readInvoiceApiResponse(invoice);
  if (data?.tenantId !== tenantId || data?.invoiceId !== invoiceId)
    throw new Error("Read-only session was given a different invoice");
}

/** The reserved address must not be reachable through any allowlist entry. */
export function assertReservedRecipientNotAllowed(allowlist: string[]): void {
  const domain = NON_ALLOWLISTED_RECIPIENT.split("@")[1]!;
  if (
    allowlist.length === 0 ||
    allowlist.includes(NON_ALLOWLISTED_RECIPIENT) ||
    allowlist.includes(domain)
  )
    throw new Error("Reserved negative address is allowlisted or unverifiable");
}

/**
 * Download links that do not name one of the tenant's own invoices. A tenant
 * may have many invoices; only a link outside its own list is foreign. A
 * download link whose target cannot be read is foreign too.
 */
export function foreignDownloads(
  urls: readonly (string | null)[],
  tenantInvoiceIds: readonly string[],
): string[] {
  const foreign: string[] = [];
  for (const url of urls) {
    if (!url) continue;
    let pathname: string;
    try {
      pathname = decodeURIComponent(
        new URL(url, "https://portal.invalid").pathname,
      );
    } catch {
      if (/downloads/i.test(url)) foreign.push("unreadable");
      continue;
    }
    const target = /(?:^|\/)downloads\/(.*)$/.exec(pathname)?.[1];
    if (target === undefined) continue;
    const id = /^tenant-invoice\/([^/]+)$/.exec(target)?.[1];
    if (!id) foreign.push("unreadable");
    else if (!tenantInvoiceIds.includes(id)) foreign.push(id);
  }
  return foreign;
}

const downloadIds = (urls: readonly (string | null)[]): string[] => [
  ...new Set(foreignDownloads(urls, [])),
];

test.describe("Live Invoice Mail Acceptance", () => {
  test.afterEach(() => {
    if (test.info().status !== "passed") {
      evidenceData.errors.push(
        "Test failed: (redacted to prevent leaking upstream errors or addresses)",
      );
    }
  });

  test.afterAll(() => {
    if (evidenceData.errors.length === 0 && evidenceData.httpCalls.length > 0) {
      evidenceData.status = "passed";
      evidenceData.exitCode = 0;
    }
    fs.mkdirSync(ARTIFACTS_DIR, { recursive: true });
    fs.writeFileSync(
      path.join(ARTIFACTS_DIR, "evidence-mail.json"),
      JSON.stringify(evidenceData, null, 2),
    );
  });

  test("genuine invoice mail provider inbox and download", async ({
    request,
    page,
    context,
  }) => {
    const config = readSpecConfig(process.env);
    const {
      apiOrigin,
      candidateSha,
      tenantId,
      sessionToken,
      readOnlyToken,
      invoiceId,
    } = config;
    evidenceData.tenantId = tenantId;
    evidenceData.invoiceId = invoiceId;
    const api = { apiOrigin, candidateSha, tenantId, token: sessionToken };
    const primaryHeaders = authorized(sessionToken, tenantId);
    const mailUrl = `${apiOrigin}/api/tenant/invoices/${invoiceId}/mail`;
    const mailPath = `/api/tenant/invoices/${invoiceId}/mail`;

    const invoice = await runInvoiceMailPreflight(
      request,
      config,
      evidenceData,
    );
    const manifestHash = invoice.artifactDownloadMetadata?.manifestHash;
    evidenceData.invoiceData = { tenantId, invoiceId, manifestHash };
    await runReadOnlyPreflight(request, config);
    assertReservedRecipientNotAllowed(config.allowlist);

    // 1. Billing profile: save the original, then the reserved address. Every
    // request that must be refused is made while that address is in place, so
    // even a broken permission check could not reach a real recipient.
    const changeRecipient = async (name: string, email: string) => {
      try {
        await overrideBillingEmail(api, config.billingStatePath, email);
      } catch (error) {
        evidenceData.errors.push(`billing_profile:${fixtureErrorCode(error)}`);
        throw error;
      }
      evidenceData.billingProfile.overrides.push(name);
    };
    try {
      const { storedBefore } = await captureBillingProfile(
        api,
        config.billingStatePath,
        config.authorizedRecipient,
      );
      evidenceData.billingProfile.captured = true;
      evidenceData.billingProfile.stored_before = storedBefore;
    } catch (error) {
      evidenceData.errors.push(`billing_profile:${fixtureErrorCode(error)}`);
      throw error;
    }
    await changeRecipient("non_allowlisted", NON_ALLOWLISTED_RECIPIENT);

    const refused = async (
      scenario: string,
      url: string,
      headers: Record<string, string>,
      expected: number[],
    ) => {
      const response = await request.post(url, { headers });
      evidenceData.httpCalls.push({
        method: "POST",
        path: new URL(url).pathname,
        scenario,
        status: response.status(),
      });
      expect(expected).toContain(response.status());
    };
    await refused(
      "wrong_tenant",
      mailUrl,
      authorized(sessionToken, "10000000-0000-0000-0000-000000000999"),
      [403],
    );
    await refused(
      "wrong_invoice",
      `${apiOrigin}/api/tenant/invoices/invoice-10000000-0000-0000-0000-000000000999/mail`,
      primaryHeaders,
      [403, 404],
    );
    await refused(
      "read_only",
      mailUrl,
      authorized(readOnlyToken, tenantId),
      [403],
    );

    const sendInvoice = async (scenario: string, key: string) => {
      const response = await request.post(mailUrl, {
        headers: authorized(sessionToken, tenantId, key),
      });
      const deliveryId = response.ok()
        ? (await readInvoiceApiResponse(response)).data?.deliveryId
        : null;
      evidenceData.httpCalls.push({
        method: "POST",
        path: mailPath,
        scenario,
        status: response.status(),
        delivery_id: deliveryId ?? null,
      });
      expect(response.status()).toBe(201);
      expect(deliveryId).toBeTruthy();
      return deliveryId as string;
    };
    const readDeliveries = async () => {
      const response = await request.get(mailUrl, { headers: primaryHeaders });
      expect(response.status()).toBe(200);
      const { data } = await readInvoiceApiResponse(response);

      return (data?.deliveries ?? []) as any[];
    };
    const runKey = Date.now();

    // 2. Non-allowlisted recipient, in the primary tenant.
    const refusedDeliveryId = await sendInvoice(
      "non_allowlisted",
      `na-live-invoice-${runKey}`,
    );
    let refusal: Record<string, unknown> | null = null;
    for (let i = 0; i < 8 && !refusal; i++) {
      await new Promise((done) => setTimeout(done, 1500));
      const delivery = (await readDeliveries()).find(
        (item) => item.deliveryId === refusedDeliveryId,
      );
      if (!["failed", "sent"].includes(delivery?.status)) continue;
      const attempt = delivery.attempts?.at(-1);
      refusal = {
        scenario: "non_allowlisted",
        deliveryId: refusedDeliveryId,
        invoiceId,
        tenantId,
        status: delivery.status,
        errorCode: attempt?.errorCode ?? null,
        outcome: attempt?.outcome ?? null,
        acceptedAt: attempt?.acceptedAt ?? null,
        retryable: attempt?.retryable ?? null,
        nextAttemptAt: delivery.nextAttemptAt ?? null,
      };
      evidenceData.durableDeliveries.push(refusal);
    }
    expect(refusal).toMatchObject({
      status: "failed",
      errorCode: "SMTP_RECIPIENT_NOT_ALLOWLISTED",
      outcome: "failed",
      acceptedAt: null,
      retryable: false,
      nextAttemptAt: null,
    });

    // 3. The authorized +approve address, for the real sends.
    await changeRecipient("approve", config.authorizedRecipient);
    const profileResponse = await request.get(
      `${apiOrigin}/api/tenant/billing/profile`,
      { headers: primaryHeaders },
    );
    evidenceData.httpCalls.push({
      method: "GET",
      path: "tenant/billing/profile",
      status: profileResponse.status(),
    });
    expect(profileResponse.status()).toBe(200);
    const profile = (await readInvoiceApiResponse(profileResponse)).data;
    evidenceData.recipientHmac = recipientHmac(
      sessionToken,
      profile?.email ?? "",
    );
    if (profile?.email !== config.authorizedRecipient)
      throw new Error("Billing profile does not use the authorized recipient");

    // 4. Normal send, then the same key again.
    const firstKey = `test-live-invoice-${runKey}`;
    const deliveryId = await sendInvoice("normal_send", firstKey);
    evidenceData.trackedResources.push({ type: "delivery", id: deliveryId });
    const attemptsOf = async () =>
      (await readDeliveries()).find((item) => item.deliveryId === deliveryId)
        ?.attempts?.length ?? 0;
    const initialAttemptsCount = await attemptsOf();
    expect(initialAttemptsCount).toBeGreaterThan(0);
    const retryDeliveryId = await sendInvoice("idempotent_retry", firstKey);
    const afterRetryAttemptsCount = await attemptsOf();
    evidenceData.durableDeliveries.push({
      scenario: "idempotent_retry",
      deliveryId: retryDeliveryId,
      idempotencyKey: firstKey,
      initialAttemptsCount,
      afterRetryAttemptsCount,
    });
    expect(retryDeliveryId).toBe(deliveryId);
    expect(afterRetryAttemptsCount).toBe(initialAttemptsCount);

    // 5. Intentional resend, then the durable readback of both.
    const resendKey = `test-live-invoice-resend-${runKey}`;
    const resendId = await sendInvoice("intentional_resend", resendKey);
    const deliveries = await readDeliveries();
    evidenceData.httpCalls.push({
      method: "GET",
      path: mailPath,
      scenario: "durable_get",
      status: 200,
    });
    evidenceData.durableHistoryCount = deliveries.length;
    for (const [scenario, id, idempotencyKey] of [
      ["first_send", deliveryId, firstKey],
      ["intentional_resend", resendId, resendKey],
    ]) {
      const delivery = deliveries.find((item) => item.deliveryId === id);
      const attempt = delivery?.attempts?.find(
        (item: any) =>
          item.outcome === "sent" && item.acceptedAt && !item.errorCode,
      );
      expect(attempt).toBeTruthy();
      evidenceData.durableDeliveries.push({
        scenario,
        deliveryId: id,
        idempotencyKey,
        status: delivery.status,
        attemptsCount: delivery.attempts.length,
        acceptedAt: attempt.acceptedAt,
        attemptOutcome: attempt.outcome,
        errorCode: attempt.errorCode,
      });
    }

    // 6. Both mails in the authorized mailbox.
    let invoiceLink: string;
    try {
      const first = await observeInvoiceMailbox(config, deliveryId);
      evidenceData.mailboxEvidence = first;
      evidenceData.resendMailboxEvidence = await observeInvoiceMailbox(
        config,
        resendId,
      );
      invoiceLink = first.invoice_link;
    } catch (error) {
      evidenceData.errors.push("Mailbox observation failed: (redacted)");
      throw error;
    }

    // 7. The mailed link, opened in a browser.
    const linkUrl = new URL(invoiceLink);
    expect(linkUrl.origin).toBe(config.portalOrigin);
    expect(linkUrl.pathname).toBe("/invoices");
    expect(linkUrl.searchParams.get("invoiceId")).toBe(invoiceId);
    const anonymous = await request.get(invoiceLink, { maxRedirects: 0 });
    expect(anonymous.status()).toBeGreaterThanOrEqual(300);

    await isolateOrigins(context, [config.portalOrigin, apiOrigin]);
    await context.setExtraHTTPHeaders({ "x-drts-candidate-sha": candidateSha });

    await useSession(context, config.portalOrigin, sessionToken);
    const primaryPage = await openInvoicePage(page, config, invoiceId);
    expect(primaryPage.selectedInvoiceId).toBe(invoiceId);
    evidenceData.downloadProof = await observeAndEvaluateDownload(
      context,
      page.locator(SELECTED_DOWNLOAD),
      primaryPage.selectedHref,
      config.portalOrigin,
      candidateSha,
      manifestHash,
      invoiceId,
      tenantId,
    );
    evidenceData.httpCalls.push({
      method: "GET",
      path: "artifactUrl",
      status: evidenceData.downloadProof.status,
    });

    // Without a session the portal asks for a login even for a signed link.
    const portalDownload = await request.get(
      new URL(primaryPage.selectedHref, config.portalOrigin).href,
      { maxRedirects: 0 },
    );
    expect([302, 307]).toContain(portalDownload.status());
    expect(portalDownload.headers()["location"]).toMatch(/\/login/);

    const forged = new URL(`/api${primaryPage.selectedHref}`, apiOrigin);
    forged.searchParams.set("sig", "invalid");
    const forgedResponse = await request.get(forged.href, {
      headers: primaryHeaders,
      maxRedirects: 0,
    });
    evidenceData.httpCalls.push({
      method: "GET",
      path: "bad_sig_api",
      status: forgedResponse.status(),
    });
    expect(forgedResponse.status()).toBe(403);
    expect((await readInvoiceApiResponse(forgedResponse)).error?.code).toBe(
      "CONTROLLED_DOWNLOAD_SIGNATURE_INVALID",
    );

    // 8. Read-only role: may open and download, may not send.
    await useSession(context, config.portalOrigin, readOnlyToken);
    const readOnlyTraffic = watchTraffic(page);
    const readOnlyPage = await openInvoicePage(page, config, invoiceId);
    expect(readOnlyPage.selectedInvoiceId).toBe(invoiceId);
    const sendButton = page.locator("button").filter({
      hasText:
        /Send invoice email|Retry pending delivery|Send another copy|寄送帳單信件|重試待寄信件|再寄一份/,
    });
    await expect(sendButton).toBeDisabled();
    await expect(
      page.getByText(
        /Billing write permission is required to send\.|需帳務寫入權限才能寄送。/,
      ),
    ).toBeVisible();
    const mutations = readOnlyTraffic.countMutations();
    await sendButton.click({ force: true });
    await page.waitForTimeout(500);
    const readOnlyProof = await observeAndEvaluateDownload(
      context,
      page.locator(SELECTED_DOWNLOAD),
      readOnlyPage.selectedHref,
      config.portalOrigin,
      candidateSha,
      manifestHash,
      invoiceId,
      tenantId,
    );
    const readOnlyInvoice = await page.request.get(
      `${config.portalOrigin}/control-plane-proxy/tenant/invoices/${invoiceId}`,
    );
    // Read after the page, so an invoice created meanwhile is not "foreign".
    const primaryIds = await listTenantInvoiceIds(api);
    const readOnlyUrls = [
      ...primaryPage.hrefs,
      ...readOnlyPage.hrefs,
      ...readOnlyTraffic.urls,
    ];
    const readOnlyForeign = foreignDownloads(readOnlyUrls, primaryIds);
    evidenceData.httpCalls.push({
      method: "GET",
      path: "read_only_portal",
      status: readOnlyInvoice.status(),
      send_disabled: true,
      selected_identity: readOnlyPage.selectedInvoiceId,
      mutation_count: mutations(),
      tenant_invoice_ids: primaryIds,
      download_ids: downloadIds(readOnlyUrls),
      foreign_download_count: readOnlyForeign.length,
      download_proof: readOnlyProof,
    });
    readOnlyTraffic.stop();
    expect(mutations()).toBe(0);
    expect(readOnlyForeign).toEqual([]);
    expect(readOnlyInvoice.status()).toBe(200);

    // 9. Second tenant: its own invoices only, never the primary tenant's.
    if (!config.secondTenant) {
      evidenceData.unimplementedLiveSurfaces.push(
        "second_tenant",
        ...config.missingInputs,
      );
      return;
    }
    const { invoiceId: ownInvoiceId, ...secondLogin } = config.secondTenant;
    const second = { ...api, ...secondLogin };
    await useSession(context, config.portalOrigin, second.token);
    const secondTraffic = watchTraffic(page);
    // Its own page first: that load teaches which action is the mail readback.
    const ownPage = await openInvoicePage(page, config, ownInvoiceId);
    expect(ownPage.selectedInvoiceId).toBe(ownInvoiceId);
    const ownResponse = await page.request.get(
      `${config.portalOrigin}/control-plane-proxy/tenant/invoices/${ownInvoiceId}`,
    );
    expect(ownResponse.status()).toBe(200);

    const secondMutations = secondTraffic.countMutations();
    const foreignPage = await openInvoicePage(page, config, invoiceId);
    const primaryMentions = await page.getByText(invoiceId).count();
    const foreignResponse = await page.request.get(
      `${config.portalOrigin}/control-plane-proxy/tenant/invoices/${invoiceId}`,
    );
    const secondIds = await listTenantInvoiceIds(second, "second_tenant");
    const secondUrls = [
      ...ownPage.hrefs,
      ...foreignPage.hrefs,
      ...secondTraffic.urls,
    ];
    const secondForeign = foreignDownloads(secondUrls, secondIds);
    evidenceData.httpCalls.push({
      method: "GET",
      path: "wrong_tenant_portal",
      status: foreignResponse.status(),
      ui_isolated: primaryMentions === 0,
      selected_identity: foreignPage.selectedInvoiceId,
      forbidden_resource: invoiceId,
      mutation_count: secondMutations(),
      tenant_invoice_ids: secondIds,
      download_ids: downloadIds(secondUrls),
      foreign_download_count: secondForeign.length,
    });
    secondTraffic.stop();
    expect(primaryMentions).toBe(0);
    expect(secondIds).not.toContain(invoiceId);
    expect(secondIds).toContain(foreignPage.selectedInvoiceId);
    expect(secondForeign).toEqual([]);
    expect(secondMutations()).toBe(0);
    expect(foreignResponse.status()).toBe(404);
    expect((await readInvoiceApiResponse(foreignResponse)).error?.code).toBe(
      "NOT_FOUND",
    );
  });
});

/** The one signed link inside the selected invoice's details. */
const SELECTED_DOWNLOAD = 'dl a[href*="/downloads/"]';

async function isolateOrigins(context: BrowserContext, allowed: string[]) {
  await context.route("**/*", (route) => {
    const url = route.request().url();
    if (url.startsWith("data:")) return route.continue();
    const parsed = URL.canParse(url) ? new URL(url) : null;
    return parsed &&
      !parsed.username &&
      !parsed.password &&
      allowed.includes(parsed.origin)
      ? route.continue()
      : route.abort("blockedbyclient");
  });
}

async function useSession(
  context: BrowserContext,
  portalOrigin: string,
  token: string,
) {
  await context.clearCookies();
  await context.addCookies([
    {
      name: "drts_tenant_session",
      value: token,
      domain: new URL(portalOrigin).hostname,
      path: "/",
    },
  ]);
}

/**
 * Loads one invoice and returns what the page selected and every link on it.
 * Signed links live 15 minutes and the API renews them only after they expire,
 * so a link about to expire is waited out and loaded again.
 */
export async function openInvoicePage(
  page: Page,
  config: Pick<SpecConfig, "portalOrigin" | "candidateSha">,
  invoiceId: string,
) {
  for (let attempt = 0; ; attempt++) {
    const response = await page.goto(
      `${config.portalOrigin}/invoices?invoiceId=${invoiceId}`,
      { waitUntil: "networkidle" },
    );
    expect(response?.status()).toBe(200);
    expect(response?.headers()["x-drts-candidate-sha"]).toBe(
      config.candidateSha,
    );
    const selectedHref =
      (await page.locator(SELECTED_DOWNLOAD).getAttribute("href")) ?? "";
    const selected = new URL(selectedHref, config.portalOrigin);
    const hrefs = await page
      .locator("a[href]")
      .evaluateAll((links) => links.map((link) => link.getAttribute("href")));
    const remaining =
      Date.parse(selected.searchParams.get("expires_at") ?? "") - Date.now();
    if (attempt === 0 && remaining < 30_000) {
      await page.waitForTimeout(Math.max(0, remaining) + 1_000);
      continue;
    }
    return {
      selectedHref,
      selectedInvoiceId:
        /^\/downloads\/tenant-invoice\/([^/]+)$/.exec(selected.pathname)?.[1] ??
        "",
      hrefs,
    };
  }
}

/**
 * Next.js sends reads and mutations as POSTs with a `next-action` id. Opening
 * an invoice triggers exactly the mail readback, so the ids seen before
 * counting starts are reads; every other POST afterwards is a mutation.
 */
export function watchTraffic(page: Pick<Page, "on" | "off">) {
  const urls: string[] = [];
  const readActions = new Set<string>();
  let counting = false;
  let mutations = 0;
  const listener = (request: Request) => {
    urls.push(request.url());
    if (request.method() !== "POST") return;
    const action = request.headers()["next-action"];
    if (!counting && action) readActions.add(action);
    else if (counting && !(action && readActions.has(action))) mutations++;
  };
  page.on("request", listener);
  return {
    urls,
    countMutations() {
      counting = true;
      mutations = 0;
      return () => mutations;
    },
    stop: () => page.off("request", listener),
  };
}

export async function observeAndEvaluateDownload(
  context: any,
  locator: any,
  expectedHref: string,
  portalOrigin: string,
  candidateSha: string,
  manifestHash: string,
  invoiceId: string,
  tenantId: string,
) {
  const expected = new URL(expectedHref, portalOrigin);
  const isExpected = (found: string) => {
    try {
      const url = new URL(found);
      return (
        url.origin === expected.origin &&
        url.pathname === expected.pathname &&
        url.search === expected.search
      );
    } catch {
      return false;
    }
  };
  const responded = context.waitForEvent("response", {
    predicate: (response: any) => isExpected(response.url()),
    timeout: 30_000,
  });
  // Headless Chromium saves a PDF instead of showing it and then no longer
  // has the response body, so the saved file is read. For a link that opens a
  // new tab, Playwright reports the download on the page that was clicked.
  const downloaded = locator.page().waitForEvent("download", {
    predicate: (download: any) => isExpected(download.url()),
    timeout: 30_000,
  });
  downloaded.catch(() => {}); // Awaited below, once the response is a PDF.

  await locator.click();
  const response = await responded;
  return await evaluateDownloadResponse(
    {
      status: () => response.status(),
      headers: () => response.headers(),
      url: () => response.url(),
      body: async () => fs.readFileSync(await (await downloaded).path()),
    },
    candidateSha,
    manifestHash,
    invoiceId,
    tenantId,
  );
}

export async function evaluateDownloadResponse(
  popupResponse: any,
  candidateSha: string,
  manifestHash: string,
  readOnlyInvoiceId: string,
  tenantId: string,
) {
  const mime = popupResponse.headers()["content-type"] || "";
  if (mime !== "application/pdf") throw new Error("Invalid mime");
  if (popupResponse.headers()["x-drts-candidate-sha"] !== candidateSha)
    throw new Error("Candidate SHA mismatch");

  const bodyBuffer = await popupResponse.body();
  if (bodyBuffer.length === 0) throw new Error("Zero bytes downloaded");
  if (bodyBuffer.subarray(0, 5).toString("latin1") !== "%PDF-")
    throw new Error("Invalid PDF magic");

  if (!manifestHash) throw new Error("Missing manifestHash");
  const downloadedHash = crypto
    .createHash("sha256")
    .update(bodyBuffer)
    .digest("hex");
  if (downloadedHash !== manifestHash) throw new Error("Hash mismatch");

  const actualUrlObj = new URL(popupResponse.url());
  const searchParams = actualUrlObj.searchParams;

  // Validate required claims
  const requiredKeys = [
    "sig",
    "manifest_hash",
    "signed_at",
    "expires_at",
    "key_id",
    "sig_v",
  ];
  for (const key of requiredKeys) {
    const values = searchParams.getAll(key);
    if (values.length === 0 || !values[0]) {
      throw new Error(`Missing signed claims in download link: ${key}`);
    }
    if (values.length > 1) {
      throw new Error(`Duplicate signed claims in download link: ${key}`);
    }
  }

  const manifestHashParam = searchParams.get("manifest_hash") as string;
  const signedAt = searchParams.get("signed_at") as string;
  const expiresAt = searchParams.get("expires_at") as string;
  const keyId = searchParams.get("key_id") as string;
  const sigV = searchParams.get("sig_v") as string;
  const sig = searchParams.get("sig") as string;

  if (manifestHashParam !== manifestHash) {
    throw new Error("Contradictory manifest hash in download link");
  }

  if (sig.trim() === "") throw new Error("Invalid sig");

  if (
    Number.isNaN(Date.parse(signedAt)) ||
    new Date(signedAt).toISOString() !== signedAt
  )
    throw new Error("Invalid signed_at");
  if (
    Number.isNaN(Date.parse(expiresAt)) ||
    new Date(expiresAt).toISOString() !== expiresAt
  )
    throw new Error("Invalid expires_at");
  if (keyId.trim() === "") throw new Error("Invalid key_id");
  if (!/^\d+$/.test(sigV)) throw new Error("Invalid sig_v");

  // Produce redacted safe query
  const safeParams = new URLSearchParams();
  safeParams.set("manifest_hash", manifestHashParam);
  safeParams.set("signed_at", signedAt);
  safeParams.set("expires_at", expiresAt);
  safeParams.set("key_id", keyId);
  safeParams.set("sig_v", sigV);
  safeParams.set("sig", "REDACTED");

  return {
    matched: true,
    manifestHash: manifestHash,
    downloadedHash: downloadedHash,
    downloadedBytes: bodyBuffer.length,
    contentType: mime,
    origin: actualUrlObj.origin,
    path: actualUrlObj.pathname,
    query: "?" + safeParams.toString(),
    status: popupResponse.status(),
    candidateSha: popupResponse.headers()["x-drts-candidate-sha"] || "",
    invoiceId: readOnlyInvoiceId,
    tenantId: tenantId,
    browserObserved: true,
  };
}
