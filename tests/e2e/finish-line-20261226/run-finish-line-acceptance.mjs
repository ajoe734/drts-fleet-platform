// Consolidated shared-dev live acceptance runner for finish-line items
// F02/F03 readback, F11 (driver earnings & statements), F14 (bank & channel
// statement amount reconciliation), and F18 (cross-tenant & cross-role
// isolation). Never prints secrets, tokens, cookies, or PII.
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const FULL_SHA_RE = /^[0-9a-f]{40}$/i;
const HEX_SHA256_RE = /^[0-9a-f]{64}$/i;
const STATEMENT_LINK_RE =
  /href\s*=\s*["'](\/artifacts\/statements\/[^"'?#]+(?:\?[^"']*)?)["']/gi;
const FOREIGN_TENANT_ID = "10000000-0000-0000-0000-000000000299";
const PRIMARY_TENANT_ID = "10000000-0000-0000-0000-000000000201";

export function sha256Hex(buffer) {
  return createHash("sha256").update(buffer).digest("hex");
}

export function normalizeOrigin(raw, label) {
  const value = String(raw ?? "")
    .trim()
    .replace(/\/+$/, "");
  if (!value) throw new Error(`Missing required origin: ${label}`);
  const parsed = new URL(value);
  const isLoopback =
    parsed.protocol === "http:" &&
    ["127.0.0.1", "localhost", "::1", "[::1]"].includes(parsed.hostname);
  if (parsed.protocol !== "https:" && !isLoopback) {
    throw new Error(`${label} must use https (or loopback http in tests).`);
  }
  return value;
}

export function parseCsvLine(line) {
  const fields = [];
  let current = "";
  let inQuotes = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (inQuotes) {
      if (ch === '"' && line[i + 1] === '"') {
        current += '"';
        i += 1;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        current += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ",") {
      fields.push(current);
      current = "";
    } else {
      current += ch;
    }
  }
  fields.push(current);
  return fields;
}

export function parseAmountMinor(text) {
  const cleaned = String(text ?? "").trim();
  const match = /^([A-Z]{3})\s+(-?\d+)\.(\d{2})$/.exec(cleaned);
  if (!match) {
    throw new Error(`Invalid formatted currency amount: "${cleaned}"`);
  }
  const currency = match[1];
  const sign = match[2].startsWith("-") ? -1 : 1;
  const whole = Math.abs(Number.parseInt(match[2], 10));
  const cents = Number.parseInt(match[3], 10);
  return { currency, amountMinor: sign * (whole * 100 + cents) };
}

export function reconcileChannelStatementCsv(csvText, statement) {
  const lines = String(csvText ?? "")
    .replace(/^\uFEFF/, "")
    .split(/\r?\n/)
    .filter((line) => line.length > 0);
  if (lines.length === 0) {
    return {
      ok: false,
      reason: "empty_csv",
      rowCount: 0,
      expectedTripCount: statement?.totals?.tripCount ?? null,
    };
  }
  const header = parseCsvLine(lines[0]);
  const fareIdx = header.indexOf("Fare");
  const shareIdx = header.indexOf("Share amount");
  if (fareIdx < 0 || shareIdx < 0) {
    return {
      ok: false,
      reason: "missing_amount_columns",
      columns: header,
    };
  }
  const rows = lines.slice(1).map(parseCsvLine);
  let fareSumMinor = 0;
  let shareSumMinor = 0;
  let fareCurrency = null;
  let shareCurrency = null;
  for (const row of rows) {
    const fare = parseAmountMinor(row[fareIdx]);
    const share = parseAmountMinor(row[shareIdx]);
    if (fareCurrency && fareCurrency !== fare.currency) {
      return { ok: false, reason: "mixed_fare_currency" };
    }
    if (shareCurrency && shareCurrency !== share.currency) {
      return { ok: false, reason: "mixed_share_currency" };
    }
    fareCurrency = fare.currency;
    shareCurrency = share.currency;
    fareSumMinor += fare.amountMinor;
    shareSumMinor += share.amountMinor;
  }
  const expectedTripCount = Number(statement?.totals?.tripCount ?? -1);
  const expectedGmvMinor = Number(statement?.totals?.gmv?.amountMinor ?? NaN);
  const expectedShareMinor = Number(
    statement?.totals?.shareTotal?.amountMinor ?? NaN,
  );
  const countMatch = rows.length === expectedTripCount;
  const gmvMatch = fareSumMinor === expectedGmvMinor;
  const shareMatch = shareSumMinor === expectedShareMinor;
  const ok = countMatch && gmvMatch && shareMatch;
  return {
    ok,
    reason: ok
      ? null
      : !countMatch
        ? "trip_count_mismatch"
        : !gmvMatch
          ? "gmv_amount_mismatch"
          : "share_amount_mismatch",
    rowCount: rows.length,
    expectedTripCount,
    fareSumMinor,
    expectedGmvMinor,
    shareSumMinor,
    expectedShareMinor,
  };
}

function minorOf(value) {
  if (typeof value === "number" && Number.isInteger(value)) return value;
  if (
    value &&
    typeof value === "object" &&
    Number.isInteger(value.amountMinor)
  ) {
    return value.amountMinor;
  }
  return null;
}

export function reconcileSettlementStatementTotals(statement) {
  const lines = Array.isArray(statement?.lines) ? statement.lines : [];
  if (lines.length === 0) {
    return { ok: false, reason: "empty_lines", lineCount: 0 };
  }
  let lineSumMinor = 0;
  for (const line of lines) {
    const amount =
      minorOf(line?.amount) ??
      minorOf(line?.total) ??
      minorOf(line?.netAmount) ??
      minorOf(line?.fare) ??
      minorOf(line?.amountMinor);
    if (amount === null) {
      return {
        ok: false,
        reason: "missing_line_amount",
        lineCount: lines.length,
      };
    }
    lineSumMinor += amount;
  }
  const expectedTotalMinor =
    minorOf(statement?.totals?.total) ??
    minorOf(statement?.totals?.net) ??
    minorOf(statement?.totals?.netTotal) ??
    minorOf(statement?.totals?.gross) ??
    minorOf(statement?.totalAmount) ??
    minorOf(statement?.totalMinor) ??
    minorOf(statement?.totals?.gmv);
  if (expectedTotalMinor === null) {
    return {
      ok: false,
      reason: "missing_statement_total",
      lineCount: lines.length,
      lineSumMinor,
    };
  }
  const ok = lineSumMinor === expectedTotalMinor;
  return {
    ok,
    reason: ok ? null : "statement_total_mismatch",
    lineCount: lines.length,
    lineSumMinor,
    expectedTotalMinor,
  };
}

export function reconcileDriverStatementRecord(statement) {
  if (!statement || typeof statement !== "object") {
    return { ok: false, reason: "missing_statement" };
  }
  const gross = minorOf(statement.grossAmount ?? statement.grossMinor);
  const fee = minorOf(statement.platformFee ?? statement.feeMinor ?? 0);
  const net = minorOf(statement.netAmount ?? statement.netPayoutMinor);
  if (gross === null || net === null || fee === null) {
    return {
      ok: false,
      reason: "missing_driver_statement_amounts",
      gross,
      fee,
      net,
    };
  }
  const expectedNet = gross - fee;
  const ok = net === expectedNet;
  return {
    ok,
    reason: ok ? null : "driver_net_arithmetic_mismatch",
    grossMinor: gross,
    feeMinor: fee,
    netMinor: net,
    expectedNetMinor: expectedNet,
  };
}

export function verifyPdfArtifactDigest(bytes, headers) {
  const contentType = String(headers.get("content-type") ?? "");
  const declaredSha = String(
    headers.get("x-drts-artifact-sha256") ?? "",
  ).trim();
  const candidateSha = String(headers.get("x-drts-candidate-sha") ?? "").trim();
  const computedSha = sha256Hex(bytes);
  const isPdf =
    contentType.toLowerCase().includes("application/pdf") &&
    bytes.subarray(0, 4).toString("latin1") === "%PDF";
  const digestPresent = HEX_SHA256_RE.test(declaredSha);
  const digestMatch =
    digestPresent && declaredSha.toLowerCase() === computedSha;
  const ok = isPdf && digestMatch;
  return {
    ok,
    reason: !isPdf
      ? "invalid_pdf_response"
      : !digestPresent
        ? "missing_sha256_header"
        : !digestMatch
          ? "sha256_mismatch"
          : null,
    contentType,
    bytes: bytes.length,
    computedSha256: computedSha,
    declaredSha256: digestPresent ? declaredSha.toLowerCase() : null,
    responseCandidateSha: FULL_SHA_RE.test(candidateSha) ? candidateSha : null,
  };
}

export function classifySecretGroups(secretNames) {
  const names = new Set(
    (secretNames ?? [])
      .map((line) => String(line ?? "").trim())
      .filter(Boolean),
  );
  const check = (expected) => {
    const present = expected.filter((name) => names.has(name));
    const missing = expected.filter((name) => !names.has(name));
    return {
      complete: missing.length === 0,
      present,
      missing,
    };
  };
  return {
    f02_google_oauth: check([
      "drts-dev-google-oauth-client-id",
      "drts-dev-google-oauth-client-secret",
    ]),
    f02_line_oauth: check([
      "drts-dev-line-channel-id",
      "drts-dev-line-channel-secret",
    ]),
    f02_facebook_oauth: check([
      "drts-dev-facebook-app-id",
      "drts-dev-facebook-app-secret",
    ]),
    f03_ecpay_psp: check([
      "drts-dev-psp-merchant-id",
      "drts-dev-psp-hash-key",
      "drts-dev-psp-hash-iv",
    ]),
    w01_mitake_sms: check([
      "drts-dev-mitake-username",
      "drts-dev-mitake-password",
    ]),
  };
}

export function evaluateRuntimeBinding(beforeSha, afterSha, expectedSha) {
  const validBefore = FULL_SHA_RE.test(String(beforeSha ?? ""));
  const validAfter = FULL_SHA_RE.test(String(afterSha ?? ""));
  const drifted = validBefore && validAfter && beforeSha !== afterSha;
  const expectedMatch =
    !expectedSha || (validBefore && beforeSha === expectedSha);
  const ok = validBefore && validAfter && !drifted && expectedMatch;
  return {
    ok,
    beforeSha: validBefore ? beforeSha : null,
    afterSha: validAfter ? afterSha : null,
    expectedSha: expectedSha || null,
    drifted,
    expectedMatch,
  };
}

export function summarizeIsolationChecks(probes) {
  const failed = probes.filter((probe) => !probe.ok);
  return {
    ok: failed.length === 0,
    total: probes.length,
    passed: probes.length - failed.length,
    failed: failed.length,
    probes,
  };
}

export function extractBankStatementLinks(html) {
  const found = [];
  const seen = new Set();
  for (const match of String(html ?? "").matchAll(STATEMENT_LINK_RE)) {
    const href = match[1].replaceAll("&amp;", "&");
    if (!seen.has(href)) {
      seen.add(href);
      found.push(href);
    }
  }
  return found;
}

function authHeader(idToken) {
  return idToken ? { authorization: `Bearer ${idToken}` } : {};
}

function extractCookieHeader(setCookies) {
  return setCookies
    .map((entry) => entry.split(";")[0]?.trim())
    .filter(Boolean)
    .join("; ");
}

function getSetCookies(response) {
  if (typeof response.headers.getSetCookie === "function") {
    return response.headers.getSetCookie();
  }
  const single = response.headers.get("set-cookie");
  return single ? [single] : [];
}

async function fetchJson(fetchImpl, url, options = {}) {
  const response = await fetchImpl(url, options);
  const text = await response.text();
  let body = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = null;
  }
  return { status: response.status, headers: response.headers, body, text };
}

async function loginBankRole(
  fetchImpl,
  bankOrigin,
  bankIdToken,
  role,
  bankCode,
) {
  const response = await fetchImpl(`${bankOrigin}/api/auth/login`, {
    method: "POST",
    redirect: "manual",
    headers: {
      ...authHeader(bankIdToken),
      "content-type": "application/json",
    },
    body: JSON.stringify({ bank: bankCode, locale: "zh", role }),
  });
  const cookieHeader = extractCookieHeader(getSetCookies(response));
  return {
    ok:
      response.status >= 200 && response.status < 400 && Boolean(cookieHeader),
    status: response.status,
    cookieHeader,
  };
}

export async function runFinishLineAcceptance(config, fetchImpl = fetch) {
  const apiOrigin = normalizeOrigin(config.apiOrigin, "API_ORIGIN");
  const bankOrigin = normalizeOrigin(config.bankOrigin, "BANK_ORIGIN");
  const channelOrigin = normalizeOrigin(config.channelOrigin, "CHANNEL_ORIGIN");
  const opsOrigin = normalizeOrigin(config.opsOrigin, "OPS_ORIGIN");
  const platformAdminOrigin = normalizeOrigin(
    config.platformAdminOrigin,
    "PLATFORM_ADMIN_ORIGIN",
  );
  const bankCode = config.bankCode || "acme";

  const beforeHealth = await fetchJson(fetchImpl, `${apiOrigin}/health`, {
    headers: authHeader(config.apiIdToken),
  });
  const beforeSha = beforeHealth.body?.candidate_sha ?? null;

  // 1. F02/F03 non-secret readback
  const providersRes = await fetchJson(
    fetchImpl,
    `${apiOrigin}/api/passenger-app/auth/providers`,
    { headers: authHeader(config.apiIdToken) },
  );
  const activeProviders = Array.isArray(providersRes.body?.data?.providers)
    ? providersRes.body.data.providers
    : [];
  const secretGroups = classifySecretGroups(config.secretNames ?? []);

  // 2. F11 Driver earnings & statement check
  let f11;
  if (!config.driverSessionToken) {
    f11 = {
      status: "pending",
      reason: "driver_session_token_not_configured",
      summaryCheck: null,
      statementsCheck: null,
      crossDriverDenial: null,
    };
  } else {
    const driverHeaders = {
      ...authHeader(config.apiIdToken),
      "x-drts-session-token": config.driverSessionToken,
    };
    const summaryRes = await fetchJson(
      fetchImpl,
      `${apiOrigin}/api/platform-earnings/summary`,
      { headers: driverHeaders },
    );
    const statementsRes = await fetchJson(
      fetchImpl,
      `${apiOrigin}/api/driver/profile/statements`,
      { headers: driverHeaders },
    );
    const items = Array.isArray(statementsRes.body?.data?.items)
      ? statementsRes.body.data.items
      : [];
    const reconciliations = items
      .slice(0, 5)
      .map((item) => reconcileDriverStatementRecord(item));
    const foreignRes = await fetchJson(
      fetchImpl,
      `${apiOrigin}/api/driver/profile/statements/stmt-foreign-does-not-exist`,
      { headers: driverHeaders },
    );
    const summaryOk = summaryRes.status === 200;
    const listOk = statementsRes.status === 200;
    const mathOk = reconciliations.every((entry) => entry.ok);
    const crossDenied = [403, 404].includes(foreignRes.status);
    f11 = {
      status:
        summaryOk && listOk && mathOk && crossDenied ? "passed" : "failed",
      summaryStatus: summaryRes.status,
      statementsStatus: statementsRes.status,
      statementCount: items.length,
      reconciliations,
      crossDriverDenial: { status: foreignRes.status, denied: crossDenied },
    };
  }

  // 3. F14 Bank & channel statement amount reconciliation
  const bankFinance = await loginBankRole(
    fetchImpl,
    bankOrigin,
    config.bankIdToken,
    "bank_finance",
    bankCode,
  );
  const bankResult = {
    loginOk: bankFinance.ok,
    loginStatus: bankFinance.status,
    pdfCheck: null,
    tenantStatementReconciliation: null,
    status: "failed",
  };
  let discoveredBankStatementPath = null;
  if (bankFinance.ok) {
    const pageRes = await fetchImpl(
      `${bankOrigin}/statements?bank=${encodeURIComponent(bankCode)}&locale=zh&role=bank_finance`,
      {
        headers: {
          ...authHeader(config.bankIdToken),
          cookie: bankFinance.cookieHeader,
        },
      },
    );
    const html = await pageRes.text();
    const links = extractBankStatementLinks(html);
    discoveredBankStatementPath = links[0] ?? null;
    if (discoveredBankStatementPath) {
      const pdfRes = await fetchImpl(
        `${bankOrigin}${discoveredBankStatementPath}`,
        {
          headers: {
            ...authHeader(config.bankIdToken),
            cookie: bankFinance.cookieHeader,
          },
        },
      );
      const pdfBytes = Buffer.from(await pdfRes.arrayBuffer());
      bankResult.pdfCheck = {
        path: discoveredBankStatementPath,
        httpStatus: pdfRes.status,
        ...verifyPdfArtifactDigest(pdfBytes, pdfRes.headers),
      };
    } else {
      bankResult.pdfCheck = {
        ok: false,
        reason: "no_statement_link_found",
        listStatus: pageRes.status,
      };
    }
  }
  if (config.tenantAdminToken) {
    const tenantStmtRes = await fetchJson(
      fetchImpl,
      `${apiOrigin}/api/tenant/settlement-statements`,
      {
        headers: {
          ...authHeader(config.apiIdToken),
          authorization: `Bearer ${config.tenantAdminToken}`,
          "x-tenant-id": PRIMARY_TENANT_ID,
        },
      },
    );
    const stmtItems = Array.isArray(tenantStmtRes.body?.data?.items)
      ? tenantStmtRes.body.data.items
      : [];
    if (tenantStmtRes.status === 200 && stmtItems.length > 0) {
      const detailRes = await fetchJson(
        fetchImpl,
        `${apiOrigin}/api/tenant/settlement-statements/${encodeURIComponent(stmtItems[0].period)}`,
        {
          headers: {
            authorization: `Bearer ${config.tenantAdminToken}`,
            "x-tenant-id": PRIMARY_TENANT_ID,
          },
        },
      );
      bankResult.tenantStatementReconciliation =
        detailRes.status === 200
          ? {
              period: stmtItems[0].period,
              ...reconcileSettlementStatementTotals(detailRes.body?.data),
            }
          : { ok: false, reason: `detail_http_${detailRes.status}` };
    } else if (tenantStmtRes.status === 200 && stmtItems.length === 0) {
      bankResult.tenantStatementReconciliation = {
        ok: false,
        reason: "no_tenant_settlement_statements",
        httpStatus: 200,
      };
    } else {
      bankResult.tenantStatementReconciliation = {
        ok: false,
        reason: `list_http_${tenantStmtRes.status}`,
        httpStatus: tenantStmtRes.status,
      };
    }
  }
  bankResult.status =
    bankResult.loginOk &&
    bankResult.pdfCheck?.ok === true &&
    bankResult.tenantStatementReconciliation?.ok === true
      ? "passed"
      : bankResult.loginOk &&
          bankResult.pdfCheck?.ok === true &&
          bankResult.tenantStatementReconciliation?.reason ===
            "no_tenant_settlement_statements"
        ? "partial"
        : "failed";

  // Channel referral statement CSV reconciliation
  const channelListRes = await fetchJson(
    fetchImpl,
    `${channelOrigin}/control-plane-proxy/partner/referral/statements`,
    { headers: authHeader(config.channelIdToken) },
  );
  const channelItems = Array.isArray(channelListRes.body?.data?.items)
    ? channelListRes.body.data.items
    : [];
  const channelResult = {
    listStatus: channelListRes.status,
    statementCount: channelItems.length,
    reconciliation: null,
    status: "failed",
  };
  if (channelListRes.status === 200 && channelItems.length > 0) {
    const period = channelItems[0].period;
    const detailRes = await fetchJson(
      fetchImpl,
      `${channelOrigin}/control-plane-proxy/partner/referral/statements/${encodeURIComponent(period)}`,
      { headers: authHeader(config.channelIdToken) },
    );
    const csvRes = await fetchImpl(
      `${channelOrigin}/control-plane-proxy/partner/referral/statements/${encodeURIComponent(period)}/artifact?format=csv`,
      { headers: authHeader(config.channelIdToken) },
    );
    const csvText = await csvRes.text();
    const contentType = String(csvRes.headers.get("content-type") ?? "");
    if (
      detailRes.status === 200 &&
      csvRes.status === 200 &&
      contentType.toLowerCase().includes("text/csv")
    ) {
      channelResult.reconciliation = {
        period,
        contentType,
        ...reconcileChannelStatementCsv(csvText, detailRes.body?.data),
      };
      channelResult.status = channelResult.reconciliation.ok
        ? "passed"
        : "failed";
    } else {
      channelResult.reconciliation = {
        ok: false,
        reason: "detail_or_csv_fetch_failed",
        detailStatus: detailRes.status,
        csvStatus: csvRes.status,
        contentType,
      };
    }
  } else if (channelListRes.status === 200 && channelItems.length === 0) {
    channelResult.status = "pending";
    channelResult.reconciliation = {
      ok: false,
      reason: "no_channel_statements_available",
    };
  }

  // 4. F18 Cross-tenant & cross-role isolation probes
  const isolationProbes = [];
  const recordProbe = async (name, url, options, allowedStatuses) => {
    const res = await fetchImpl(url, options);
    const ok = allowedStatuses.includes(res.status);
    isolationProbes.push({
      name,
      httpStatus: res.status,
      expected: allowedStatuses,
      ok,
    });
  };

  for (const [label, path] of [
    ["unauth_api_tenant_invoices", "/api/tenant/invoices"],
    ["unauth_api_driver_statements", "/api/driver/profile/statements"],
    ["unauth_api_fleet_statements", "/api/fleet-partner/statements"],
    ["unauth_api_agency_trips", "/api/agency/trip-records"],
    ["unauth_api_settlement_matrix", "/api/settlement/matrix"],
  ]) {
    await recordProbe(label, `${apiOrigin}${path}`, {}, [401, 403]);
  }

  for (const [label, origin] of [
    ["unauth_iam_ops_console", opsOrigin],
    ["unauth_iam_platform_admin", platformAdminOrigin],
    ["unauth_iam_bank_console", bankOrigin],
    ["unauth_iam_channel_portal", channelOrigin],
  ]) {
    await recordProbe(label, `${origin}/`, { redirect: "manual" }, [401, 403]);
  }

  const bankViewer = await loginBankRole(
    fetchImpl,
    bankOrigin,
    config.bankIdToken,
    "bank_ops_viewer",
    bankCode,
  );
  if (bankViewer.ok && discoveredBankStatementPath) {
    await recordProbe(
      "bank_ops_viewer_statement_pdf_denied",
      `${bankOrigin}${discoveredBankStatementPath}`,
      {
        headers: {
          ...authHeader(config.bankIdToken),
          cookie: bankViewer.cookieHeader,
        },
      },
      [403],
    );
  } else {
    isolationProbes.push({
      name: "bank_ops_viewer_statement_pdf_denied",
      httpStatus: bankViewer.status,
      expected: [403],
      ok: false,
      reason: bankViewer.ok
        ? "no_statement_link_discovered"
        : "bank_viewer_login_failed",
    });
  }

  if (config.tenantAdminToken) {
    const adminHeaders = {
      authorization: `Bearer ${config.tenantAdminToken}`,
      "x-tenant-id": PRIMARY_TENANT_ID,
    };
    await recordProbe(
      "cross_realm_tenant_admin_driver_statements",
      `${apiOrigin}/api/driver/profile/statements`,
      { headers: adminHeaders },
      [401, 403],
    );
    await recordProbe(
      "cross_realm_tenant_admin_fleet_statements",
      `${apiOrigin}/api/fleet-partner/statements`,
      { headers: adminHeaders },
      [401, 403],
    );
    await recordProbe(
      "cross_tenant_admin_foreign_settlement_statements",
      `${apiOrigin}/api/tenant/settlement-statements`,
      {
        headers: {
          authorization: `Bearer ${config.tenantAdminToken}`,
          "x-tenant-id": FOREIGN_TENANT_ID,
        },
      },
      [403, 404],
    );
    await recordProbe(
      "cross_tenant_admin_foreign_invoices",
      `${apiOrigin}/api/tenant/invoices`,
      {
        headers: {
          authorization: `Bearer ${config.tenantAdminToken}`,
          "x-tenant-id": FOREIGN_TENANT_ID,
        },
      },
      [403, 404],
    );
  }

  if (config.tenantOpsToken) {
    const opsHeaders = {
      authorization: `Bearer ${config.tenantOpsToken}`,
      "x-tenant-id": PRIMARY_TENANT_ID,
    };
    await recordProbe(
      "cross_role_tenant_ops_settlement_statements",
      `${apiOrigin}/api/tenant/settlement-statements`,
      { headers: opsHeaders },
      [403],
    );
    await recordProbe(
      "cross_role_tenant_ops_invoices",
      `${apiOrigin}/api/tenant/invoices`,
      { headers: opsHeaders },
      [403],
    );
  }

  const f18 = summarizeIsolationChecks(isolationProbes);

  const afterHealth = await fetchJson(fetchImpl, `${apiOrigin}/health`, {
    headers: authHeader(config.apiIdToken),
  });
  const afterSha = afterHealth.body?.candidate_sha ?? null;
  const runtimeBinding = evaluateRuntimeBinding(
    beforeSha,
    afterSha,
    config.expectedRuntimeSha,
  );

  const passed =
    runtimeBinding.ok &&
    f18.ok &&
    bankResult.status !== "failed" &&
    channelResult.status !== "failed" &&
    f11.status !== "failed";

  return {
    schema: "finish-line-shared-dev-acceptance/v1",
    generatedAt: new Date().toISOString(),
    runtimeBinding,
    f02_f03_readback: {
      providersStatus: providersRes.status,
      activeProviders,
      secretGroups,
    },
    f11_driver_earnings_statements: f11,
    f14_statement_reconciliation: {
      bank: bankResult,
      channel: channelResult,
    },
    f18_isolation: f18,
    overallPassed: passed,
  };
}

export function renderSummaryMarkdown(receipt) {
  const lines = [
    "# Shared-Dev Finish-Line Acceptance Receipt",
    "",
    `- Generated at: \`${receipt.generatedAt}\``,
    `- Runtime SHA (before/after): \`${receipt.runtimeBinding.beforeSha}\` / \`${receipt.runtimeBinding.afterSha}\` (ok: ${receipt.runtimeBinding.ok})`,
    `- Overall passed (excluding pending external/fixture inputs): **${receipt.overallPassed}**`,
    "",
    "## F02/F03 Non-Secret Readback",
    `- Active passenger auth providers: \`${JSON.stringify(receipt.f02_f03_readback.activeProviders)}\``,
    ...Object.entries(receipt.f02_f03_readback.secretGroups).map(
      ([k, v]) =>
        `- ${k}: complete=${v.complete} (present=${v.present.length}, missing=${v.missing.join(", ") || "none"})`,
    ),
    "",
    "## F11 Driver Earnings & Statements",
    `- Status: **${receipt.f11_driver_earnings_statements.status}**` +
      (receipt.f11_driver_earnings_statements.reason
        ? ` (${receipt.f11_driver_earnings_statements.reason})`
        : ""),
    "",
    "## F14 Statement Amount Reconciliation",
    `- Bank: **${receipt.f14_statement_reconciliation.bank.status}** (pdf=${receipt.f14_statement_reconciliation.bank.pdfCheck?.ok}, tenantTotals=${receipt.f14_statement_reconciliation.bank.tenantStatementReconciliation?.ok ?? "n/a"})`,
    `- Channel: **${receipt.f14_statement_reconciliation.channel.status}** (csv=${receipt.f14_statement_reconciliation.channel.reconciliation?.ok ?? "n/a"}, reason=${receipt.f14_statement_reconciliation.channel.reconciliation?.reason ?? "none"})`,
    "",
    "## F18 Cross-Tenant & Cross-Role Isolation",
    `- Passed: **${receipt.f18_isolation.passed}/${receipt.f18_isolation.total}** (failed=${receipt.f18_isolation.failed})`,
    ...receipt.f18_isolation.probes.map(
      (probe) =>
        `- [${probe.ok ? "PASS" : "FAIL"}] ${probe.name}: HTTP ${probe.httpStatus} (expected ${probe.expected.join("/")})`,
    ),
    "",
  ];
  return lines.join("\n");
}

async function main() {
  const outDir = resolve(
    process.env.FINISH_LINE_OUT_DIR || ".artifacts/finish-line-20261226",
  );
  mkdirSync(outDir, { recursive: true });
  const secretNamesPath = process.env.SECRET_NAMES_FILE?.trim();
  const secretNames = secretNamesPath
    ? readFileSync(secretNamesPath, "utf8").split(/\r?\n/)
    : [];
  const receipt = await runFinishLineAcceptance({
    apiOrigin: process.env.DRTS_DEV_API_ORIGIN,
    bankOrigin: process.env.DRTS_DEV_BANK_CONSOLE_ORIGIN,
    channelOrigin: process.env.DRTS_DEV_CHANNEL_PARTNER_ORIGIN,
    opsOrigin: process.env.DRTS_DEV_OPS_CONSOLE_ORIGIN,
    platformAdminOrigin: process.env.DRTS_DEV_PLATFORM_ADMIN_ORIGIN,
    bankCode: process.env.DRTS_DEV_BANK_CODE || "acme",
    expectedRuntimeSha: process.env.EXPECTED_RUNTIME_SHA?.trim() || null,
    apiIdToken: process.env.API_ID_TOKEN?.trim() || "",
    bankIdToken: process.env.BANK_ID_TOKEN?.trim() || "",
    channelIdToken: process.env.CHANNEL_ID_TOKEN?.trim() || "",
    tenantAdminToken: process.env.TENANT_ADMIN_SESSION_TOKEN?.trim() || "",
    tenantOpsToken: process.env.TENANT_OPS_SESSION_TOKEN?.trim() || "",
    driverSessionToken: process.env.DRIVER_SESSION_TOKEN?.trim() || "",
    secretNames,
  });
  writeFileSync(
    join(outDir, "receipt.json"),
    `${JSON.stringify(receipt, null, 2)}\n`,
  );
  const markdown = renderSummaryMarkdown(receipt);
  writeFileSync(join(outDir, "summary.md"), markdown);
  process.stdout.write(markdown);
  if (!receipt.overallPassed) {
    process.exitCode = 1;
  }
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  await main();
}
