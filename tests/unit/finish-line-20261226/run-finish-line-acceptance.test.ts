import { describe, expect, it } from "vitest";
import {
  classifySecretGroups,
  evaluateRuntimeBinding,
  extractBankStatementLinks,
  parseAmountMinor,
  parseCsvLine,
  reconcileChannelStatementCsv,
  reconcileDriverStatementRecord,
  reconcileSettlementStatementTotals,
  runFinishLineAcceptance,
  sha256Hex,
  summarizeIsolationChecks,
  verifyPdfArtifactDigest,
} from "../../e2e/finish-line-20261226/run-finish-line-acceptance.mjs";

const SHA_A = "a8a8440a91ed3a017dd55e4f47660e9f7bf948ef";
const SHA_B = "20cc24bd5242acf941e9038bc8c5e80190dd4377";

function fakeFetch(routes: Record<string, (init?: RequestInit) => Response>) {
  return async (url: string | URL | Request, init?: RequestInit) => {
    const href = String(url);
    const handler = routes[href];
    if (!handler) {
      return new Response(JSON.stringify({ error: "not_mocked", href }), {
        status: 404,
        headers: { "content-type": "application/json" },
      });
    }
    return handler(init);
  };
}

describe("finish-line shared-dev acceptance helpers", () => {
  it("parses CSV lines with quoted fields and currency amounts in minor units", () => {
    expect(parseCsvLine('a,"b,c","d""e",TWD 12.34')).toEqual([
      "a",
      "b,c",
      'd"e',
      "TWD 12.34",
    ]);
    expect(parseAmountMinor("TWD 105.50")).toEqual({
      currency: "TWD",
      amountMinor: 10550,
    });
    expect(parseAmountMinor("TWD -1.25")).toEqual({
      currency: "TWD",
      amountMinor: -125,
    });
  });

  it("reconciles channel CSV sums against statement totals and catches 1-cent drift", () => {
    const csv = [
      "Statement ID,Period,Trip ID,Completed at,Partner entry,Fare,Share rate type,Share rate value,Share amount,Manifest SHA-256",
      "st-1,2026-11,t1,2026-11-01,yuhe,TWD 200.00,percent,10,TWD 20.00,abc",
      "st-1,2026-11,t2,2026-11-02,yuhe,TWD 150.50,percent,10,TWD 15.05,abc",
    ].join("\n");
    expect(
      reconcileChannelStatementCsv(csv, {
        totals: {
          tripCount: 2,
          gmv: { amountMinor: 35050, currency: "TWD" },
          shareTotal: { amountMinor: 3505, currency: "TWD" },
        },
      }),
    ).toMatchObject({ ok: true, rowCount: 2, fareSumMinor: 35050 });

    expect(
      reconcileChannelStatementCsv(csv, {
        totals: {
          tripCount: 2,
          gmv: { amountMinor: 35050, currency: "TWD" },
          shareTotal: { amountMinor: 3506, currency: "TWD" },
        },
      }),
    ).toMatchObject({ ok: false, reason: "share_amount_mismatch" });
  });

  it("reconciles settlement statement line sums and catches total mismatch", () => {
    expect(
      reconcileSettlementStatementTotals({
        lines: [
          { amount: { amountMinor: 10000 } },
          { amount: { amountMinor: 2500 } },
        ],
        totals: { total: { amountMinor: 12500 } },
      }),
    ).toMatchObject({ ok: true, lineSumMinor: 12500 });

    expect(
      reconcileSettlementStatementTotals({
        lines: [{ amount: { amountMinor: 10000 } }],
        totals: { total: { amountMinor: 9999 } },
      }),
    ).toMatchObject({ ok: false, reason: "statement_total_mismatch" });
  });

  it("reconciles driver statement gross minus fee equals net", () => {
    expect(
      reconcileDriverStatementRecord({
        grossAmount: 50000,
        platformFee: 5000,
        netAmount: 45000,
      }),
    ).toMatchObject({ ok: true, netMinor: 45000 });
    expect(
      reconcileDriverStatementRecord({
        grossAmount: 50000,
        platformFee: 5000,
        netAmount: 44999,
      }),
    ).toMatchObject({ ok: false, reason: "driver_net_arithmetic_mismatch" });
  });

  it("verifies PDF magic header and SHA-256 digest and rejects tampered bytes", () => {
    const bytes = Buffer.from("%PDF-1.7\nhello");
    const digest = sha256Hex(bytes);
    const headers = new Headers({
      "content-type": "application/pdf",
      "x-drts-artifact-sha256": digest,
      "x-drts-candidate-sha": SHA_A,
    });
    expect(verifyPdfArtifactDigest(bytes, headers)).toMatchObject({
      ok: true,
      computedSha256: digest,
    });
    expect(
      verifyPdfArtifactDigest(Buffer.from("%PDF-1.7\ntampered"), headers),
    ).toMatchObject({ ok: false, reason: "sha256_mismatch" });
  });

  it("classifies secret presence without exposing secret values", () => {
    const groups = classifySecretGroups([
      "drts-dev-google-oauth-client-id",
      "drts-dev-psp-merchant-id",
      "drts-dev-psp-hash-key",
      "drts-dev-psp-hash-iv",
    ]);
    expect(groups.f03_ecpay_psp.complete).toBe(true);
    expect(groups.f02_google_oauth.complete).toBe(false);
    expect(groups.f02_google_oauth.missing).toEqual([
      "drts-dev-google-oauth-client-secret",
    ]);
  });

  it("detects runtime SHA drift and isolation failures", () => {
    expect(evaluateRuntimeBinding(SHA_A, SHA_A, SHA_A).ok).toBe(true);
    expect(evaluateRuntimeBinding(SHA_A, SHA_B, SHA_A)).toMatchObject({
      ok: false,
      drifted: true,
    });
    expect(
      summarizeIsolationChecks([
        { name: "a", httpStatus: 403, expected: [403], ok: true },
        { name: "b", httpStatus: 200, expected: [403], ok: false },
      ]),
    ).toMatchObject({ ok: false, passed: 1, failed: 1 });
  });

  it("extracts unique relative bank statement links", () => {
    const html =
      '<a href="/artifacts/statements/s1.pdf">1</a><a href="/artifacts/statements/s1.pdf">dup</a><a href="/artifacts/statements/s2.pdf?v=1">2</a>';
    expect(extractBankStatementLinks(html)).toEqual([
      "/artifacts/statements/s1.pdf",
      "/artifacts/statements/s2.pdf?v=1",
    ]);
  });

  it("passes end-to-end against mock HTTP when all checks match and fails on drift", async () => {
    const pdfBytes = Buffer.from("%PDF-1.7\nstatement-bytes");
    const pdfDigest = sha256Hex(pdfBytes);
    const channelCsv = [
      "Statement ID,Period,Trip ID,Completed at,Partner entry,Fare,Share rate type,Share rate value,Share amount,Manifest SHA-256",
      "rs-1,2026-11,t1,2026-11-01,yuhe,TWD 100.00,percent,10,TWD 10.00,abc",
    ].join("\n");
    const makeRoutes = (secondHealthSha: string) => {
      let healthCalls = 0;
      return fakeFetch({
        "http://127.0.0.1:4001/health": () => {
          healthCalls += 1;
          return new Response(
            JSON.stringify({
              candidate_sha: healthCalls === 1 ? SHA_A : secondHealthSha,
            }),
            { status: 200 },
          );
        },
        "http://127.0.0.1:4001/api/passenger-app/auth/providers": () =>
          new Response(JSON.stringify({ data: { providers: ["email"] } }), {
            status: 200,
          }),
        "http://127.0.0.1:4001/api/platform-earnings/summary": () =>
          new Response(JSON.stringify({ data: { grossMinor: 50000 } }), {
            status: 200,
          }),
        "http://127.0.0.1:4001/api/driver/profile/statements": (init) => {
          const headers = new Headers(init?.headers);
          if (headers.get("authorization") === "Bearer admin-tok") {
            return new Response("", { status: 403 });
          }
          if (!headers.get("x-drts-session-token")) {
            return new Response("", { status: 401 });
          }
          return new Response(
            JSON.stringify({
              data: {
                items: [
                  {
                    grossAmount: 50000,
                    platformFee: 5000,
                    netAmount: 45000,
                  },
                ],
              },
            }),
            { status: 200 },
          );
        },
        "http://127.0.0.1:4001/api/driver/profile/statements/stmt-foreign-does-not-exist":
          () => new Response("", { status: 404 }),
        "http://127.0.0.1:4001/api/fleet-partner/statements": () =>
          new Response("", { status: 403 }),
        "http://127.0.0.1:4001/api/agency/trip-records": () =>
          new Response("", { status: 401 }),
        "http://127.0.0.1:4001/api/settlement/matrix": () =>
          new Response("", { status: 401 }),
        "http://127.0.0.1:4001/api/tenant/invoices": () =>
          new Response("", { status: 403 }),
        "http://127.0.0.1:4001/api/tenant/settlement-statements": (init) => {
          const headers = new Headers(init?.headers);
          if (headers.get("authorization") === "Bearer ops-tok") {
            return new Response("", { status: 403 });
          }
          if (
            headers.get("x-tenant-id") ===
            "10000000-0000-0000-0000-000000000299"
          ) {
            return new Response("", { status: 403 });
          }
          return new Response(
            JSON.stringify({ data: { items: [{ period: "2026-11" }] } }),
            { status: 200 },
          );
        },
        "http://127.0.0.1:4001/api/tenant/settlement-statements/2026-11": () =>
          new Response(
            JSON.stringify({
              data: {
                lines: [{ amount: { amountMinor: 10000 } }],
                totals: { total: { amountMinor: 10000 } },
              },
            }),
            { status: 200 },
          ),
        "http://127.0.0.1:4002/": () => new Response("", { status: 403 }),
        "http://127.0.0.1:4002/api/auth/login": (init) => {
          const parsed = JSON.parse(String(init?.body ?? "{}"));
          return new Response(null, {
            status: 303,
            headers: {
              "set-cookie": `drts_bank_role=${parsed.role}; HttpOnly; Path=/`,
            },
          });
        },
        "http://127.0.0.1:4002/statements?bank=acme&locale=zh&role=bank_finance":
          () =>
            new Response('<a href="/artifacts/statements/s1.pdf">pdf</a>', {
              status: 200,
            }),
        "http://127.0.0.1:4002/artifacts/statements/s1.pdf": (init) => {
          const headers = new Headers(init?.headers);
          if (headers.get("cookie")?.includes("bank_ops_viewer")) {
            return new Response("", { status: 403 });
          }
          return new Response(pdfBytes, {
            status: 200,
            headers: {
              "content-type": "application/pdf",
              "x-drts-artifact-sha256": pdfDigest,
              "x-drts-candidate-sha": SHA_A,
            },
          });
        },
        "http://127.0.0.1:4003/": () => new Response("", { status: 403 }),
        "http://127.0.0.1:4003/control-plane-proxy/partner/referral/statements":
          () =>
            new Response(
              JSON.stringify({ data: { items: [{ period: "2026-11" }] } }),
              { status: 200 },
            ),
        "http://127.0.0.1:4003/control-plane-proxy/partner/referral/statements/2026-11":
          () =>
            new Response(
              JSON.stringify({
                data: {
                  totals: {
                    tripCount: 1,
                    gmv: { amountMinor: 10000, currency: "TWD" },
                    shareTotal: { amountMinor: 1000, currency: "TWD" },
                  },
                },
              }),
              { status: 200 },
            ),
        "http://127.0.0.1:4003/control-plane-proxy/partner/referral/statements/2026-11/artifact?format=csv":
          () =>
            new Response(channelCsv, {
              status: 200,
              headers: { "content-type": "text/csv; charset=utf-8" },
            }),
        "http://127.0.0.1:4004/": () => new Response("", { status: 403 }),
        "http://127.0.0.1:4005/": () => new Response("", { status: 403 }),
      });
    };

    const config = {
      apiOrigin: "http://127.0.0.1:4001",
      bankOrigin: "http://127.0.0.1:4002",
      channelOrigin: "http://127.0.0.1:4003",
      opsOrigin: "http://127.0.0.1:4004",
      platformAdminOrigin: "http://127.0.0.1:4005",
      bankCode: "acme",
      expectedRuntimeSha: SHA_A,
      tenantAdminToken: "admin-tok",
      tenantOpsToken: "ops-tok",
      driverSessionToken: "drv-tok",
      secretNames: ["drts-dev-psp-merchant-id"],
    };

    const ok = await runFinishLineAcceptance(config, makeRoutes(SHA_A));
    expect(ok.overallPassed).toBe(true);
    expect(ok.f11_driver_earnings_statements.status).toBe("passed");
    expect(ok.f14_statement_reconciliation.bank.status).toBe("passed");
    expect(ok.f14_statement_reconciliation.channel.status).toBe("passed");
    expect(ok.f18_isolation.ok).toBe(true);

    const drifted = await runFinishLineAcceptance(config, makeRoutes(SHA_B));
    expect(drifted.overallPassed).toBe(false);
    expect(drifted.runtimeBinding.drifted).toBe(true);
  });
});
