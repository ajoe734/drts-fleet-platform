import { describe, expect, it } from "vitest";
import {
  classifySecretGroups,
  evaluateRuntimeBinding,
  extractBankStatementLinks,
  parseAmountMinor,
  parseCsvLine,
  parseDecimalToCents,
  reconcileBankStatementCsvs,
  reconcileChannelStatementCsv,
  reconcileDriverStatementRecord,
  reconcileSettlementStatementTotals,
  resolveControlledDownloadUrl,
  runFinishLineAcceptance,
  sha256Hex,
  summarizeIsolationChecks,
  verifyControlledPdfDownload,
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
    expect(parseDecimalToCents("1200")).toBe(120000);
    expect(parseDecimalToCents("1200.5")).toBe(120050);
    expect(parseDecimalToCents("TWD 12.34")).toBe(1234);
  });

  it("reconciles channel CSV sums for both camelCase and snake_case API payloads", () => {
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
          trip_count: 2,
          gmv: { amount_minor: 35050, currency: "TWD" },
          share_total: { amount_minor: 3505, currency: "TWD" },
        },
      }),
    ).toMatchObject({ ok: true, rowCount: 2, shareSumMinor: 3505 });

    expect(
      reconcileChannelStatementCsv(csv, {
        totals: {
          trip_count: 2,
          gmv: { amount_minor: 35050, currency: "TWD" },
          share_total: { amount_minor: 3506, currency: "TWD" },
        },
      }),
    ).toMatchObject({ ok: false, reason: "share_amount_mismatch" });
  });

  it("reconciles bank summary vs detail CSV exports and catches 1-cent drift", () => {
    const summaryCsv = [
      "Period,StatementNo,ProgramLabel,Status,IssuedAt,DueAt,TotalFareAmount,TotalSubsidisedAmount,TotalPaidAmount,TotalIssuerPayableAmount,TotalTrips",
      '2026-03,ST-1,"Acme",issued,"2026-04-01","2026-04-30",350.50,100.00,250.50,100.00,2',
    ].join("\n");
    const detailCsv = [
      "Period,StatementNo,TripID,OrderNo,TripDate,RouteLabel,FareAmount,SubsidisedAmount,PaidAmount,BenefitReferenceMasked,CardholderReferenceMasked,CardReferenceMasked,Disputed",
      '2026-03,ST-1,t1,o1,"2026-03-01","A->B",200.00,60.00,140.00,"*","*","*",false',
      '2026-03,ST-1,t2,o2,"2026-03-02","C->D",150.50,40.00,110.50,"*","*","*",false',
    ].join("\n");
    expect(
      reconcileBankStatementCsvs(summaryCsv, detailCsv, "2026-03"),
    ).toMatchObject({ ok: true, rowCount: 2, fareSumCents: 35050 });

    const driftedSummary = summaryCsv.replace("250.50", "250.51");
    expect(
      reconcileBankStatementCsvs(driftedSummary, detailCsv, "2026-03"),
    ).toMatchObject({ ok: false, reason: "bank_paid_sum_mismatch" });
  });

  it("reconciles settlement statement line sums and catches total mismatch", () => {
    expect(
      reconcileSettlementStatementTotals({
        lines: [
          { amount: { amount_minor: 10000 } },
          { amount: { amount_minor: 2500 } },
        ],
        totals: { total: { amount_minor: 12500 } },
      }),
    ).toMatchObject({ ok: true, lineSumMinor: 12500 });

    expect(
      reconcileSettlementStatementTotals({
        lines: [{ amount: { amountMinor: 10000 } }],
        totals: { total: { amountMinor: 9999 } },
      }),
    ).toMatchObject({ ok: false, reason: "statement_total_mismatch" });
  });

  it("reconciles driver statement gross minus fee plus subsidy equals net (camel, snake, and lines)", () => {
    expect(
      reconcileDriverStatementRecord({
        grossAmount: 50000,
        platformFee: 5000,
        netAmount: 45000,
      }),
    ).toMatchObject({ ok: true, netMinor: 45000 });
    expect(
      reconcileDriverStatementRecord({
        gross_minor: 50000,
        fee_minor: 5000,
        subsidy_minor: 1000,
        adjustment_minor: -500,
        net_payout_minor: 45500,
      }),
    ).toMatchObject({ ok: true, netMinor: 45500 });
    expect(
      reconcileDriverStatementRecord({
        gross_earning: { amount_minor: 140000, currency: "TWD" },
        service_fee: { amount_minor: 14000, currency: "TWD" },
        subsidy: { amount_minor: 20000, currency: "TWD" },
        net_amount: { amount_minor: 146000, currency: "TWD" },
        lines: [
          {
            gross_earning: { amount_minor: 80000, currency: "TWD" },
            service_fee: { amount_minor: 8000, currency: "TWD" },
            subsidy: { amount_minor: 10000, currency: "TWD" },
            net_amount: { amount_minor: 82000, currency: "TWD" },
          },
          {
            gross_earning: { amount_minor: 60000, currency: "TWD" },
            service_fee: { amount_minor: 6000, currency: "TWD" },
            subsidy: { amount_minor: 10000, currency: "TWD" },
            net_amount: { amount_minor: 64000, currency: "TWD" },
          },
        ],
      }),
    ).toMatchObject({ ok: true, lineCount: 2, lineNetSumMinor: 146000 });
    expect(
      reconcileDriverStatementRecord({
        gross_earning: { amount_minor: 140000, currency: "TWD" },
        service_fee: { amount_minor: 14000, currency: "TWD" },
        subsidy: { amount_minor: 20000, currency: "TWD" },
        net_amount: { amount_minor: 146000, currency: "TWD" },
        lines: [
          {
            gross_earning: { amount_minor: 80000, currency: "TWD" },
            service_fee: { amount_minor: 8000, currency: "TWD" },
            subsidy: { amount_minor: 10000, currency: "TWD" },
            net_amount: { amount_minor: 82000, currency: "TWD" },
          },
        ],
      }),
    ).toMatchObject({
      ok: false,
      reason: "driver_statement_lines_sum_mismatch",
    });
    expect(
      reconcileDriverStatementRecord({
        gross_amount: 50000,
        platform_fee: 5000,
        net_amount: 44999,
      }),
    ).toMatchObject({ ok: false, reason: "driver_net_arithmetic_mismatch" });
  });

  it("resolves controlled download URLs and verifies driver-statement PDF manifest hash", () => {
    expect(
      resolveControlledDownloadUrl(
        "/downloads/report/s1?sig=abc",
        "http://127.0.0.1:4001/",
      ),
    ).toBe("http://127.0.0.1:4001/api/downloads/report/s1?sig=abc");
    expect(
      resolveControlledDownloadUrl(
        "/api/downloads/report/s1?sig=abc",
        "http://127.0.0.1:4001",
      ),
    ).toBe("http://127.0.0.1:4001/api/downloads/report/s1?sig=abc");
    expect(
      resolveControlledDownloadUrl(
        "https://api.example.test/api/downloads/report/s1?sig=abc",
        "http://127.0.0.1:4001",
      ),
    ).toBe("https://api.example.test/api/downloads/report/s1?sig=abc");
    expect(
      resolveControlledDownloadUrl("", "http://127.0.0.1:4001"),
    ).toBeNull();

    const pdf = Buffer.from("%PDF-1.7\ndriver-statement");
    const hash = sha256Hex(pdf);
    const pdfHeaders = new Headers({ "content-type": "application/pdf" });
    expect(verifyControlledPdfDownload(pdf, pdfHeaders, hash)).toMatchObject({
      ok: true,
      manifestHashMatch: true,
      computedSha256: hash,
    });
    expect(
      verifyControlledPdfDownload(
        Buffer.from("%PDF-1.7\ntampered"),
        pdfHeaders,
        hash,
      ),
    ).toMatchObject({ ok: false, reason: "manifest_hash_mismatch" });
    expect(
      verifyControlledPdfDownload(Buffer.from("not-a-pdf"), pdfHeaders, hash),
    ).toMatchObject({ ok: false, reason: "invalid_pdf_response" });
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

  it("passes end-to-end via ops proxy F11 + bank CSV F14 + snake_case channel F14 without auth on public API routes", async () => {
    const pdfBytes = Buffer.from("%PDF-1.7\nstatement-bytes");
    const pdfDigest = sha256Hex(pdfBytes);
    const driverPdfBytes = Buffer.from("%PDF-1.7\ndriver-statement-bytes");
    const driverPdfDigest = sha256Hex(driverPdfBytes);
    const driverSignedUrl = `/downloads/report/stmt-1?manifest_hash=${driverPdfDigest}&sig=redacted-test-sig`;
    const channelCsv = [
      "Statement ID,Period,Trip ID,Completed at,Partner entry,Fare,Share rate type,Share rate value,Share amount,Manifest SHA-256",
      "rs-1,2026-11,t1,2026-11-01,yuhe,TWD 100.00,percent,10,TWD 10.00,abc",
    ].join("\n");
    const bankSummaryCsv = [
      "Period,StatementNo,ProgramLabel,Status,IssuedAt,DueAt,TotalFareAmount,TotalSubsidisedAmount,TotalPaidAmount,TotalIssuerPayableAmount,TotalTrips",
      '2026-03,ST-1,"Acme",issued,"2026-04-01","2026-04-30",100.00,20.00,80.00,20.00,1',
    ].join("\n");
    const bankDetailCsv = [
      "Period,StatementNo,TripID,OrderNo,TripDate,RouteLabel,FareAmount,SubsidisedAmount,PaidAmount,BenefitReferenceMasked,CardholderReferenceMasked,CardReferenceMasked,Disputed",
      '2026-03,ST-1,t1,o1,"2026-03-01","A->B",100.00,20.00,80.00,"*","*","*",false',
    ].join("\n");
    const makeRoutes = (secondHealthSha: string) => {
      let healthCalls = 0;
      return fakeFetch({
        "http://127.0.0.1:4001/health": (init) => {
          const auth = new Headers(init?.headers).get("authorization");
          if (auth) return new Response("", { status: 403 });
          healthCalls += 1;
          return new Response(
            JSON.stringify({
              candidate_sha: healthCalls === 1 ? SHA_A : secondHealthSha,
            }),
            { status: 200 },
          );
        },
        "http://127.0.0.1:4001/api/passenger-app/auth/providers": (init) => {
          const auth = new Headers(init?.headers).get("authorization");
          if (auth) return new Response("", { status: 403 });
          return new Response(
            JSON.stringify({ data: { providers: ["email", "phone"] } }),
            { status: 200 },
          );
        },
        "http://127.0.0.1:4001/api/driver/profile/statements": () =>
          new Response("", { status: 403 }),
        "http://127.0.0.1:4001/api/fleet-partner/statements": () =>
          new Response("", { status: 403 }),
        "http://127.0.0.1:4001/api/agency/trip-records": () =>
          new Response("", { status: 401 }),
        "http://127.0.0.1:4001/api/settlement/matrix": () =>
          new Response("", { status: 401 }),
        "http://127.0.0.1:4001/api/tenant/invoices": () =>
          new Response("", { status: 403 }),
        "http://127.0.0.1:4001/api/tenant/settlement-statements": () =>
          new Response("", { status: 403 }),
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
            new Response(
              '<a href="/artifacts/statements/settlement-statement-tenant-demo-001-2026-03.pdf?bank=acme&locale=zh&role=bank_finance">pdf</a>',
              { status: 200 },
            ),
        "http://127.0.0.1:4002/artifacts/statements/settlement-statement-tenant-demo-001-2026-03.pdf?bank=acme&locale=zh&role=bank_finance":
          (init) => {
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
        "http://127.0.0.1:4002/api/statements/export?bank=acme&role=bank_finance":
          () =>
            new Response(bankSummaryCsv, {
              status: 200,
              headers: { "content-type": "text/csv; charset=utf-8" },
            }),
        "http://127.0.0.1:4002/api/statements/2026-03/export?bank=acme&role=bank_finance":
          () =>
            new Response(bankDetailCsv, {
              status: 200,
              headers: { "content-type": "text/csv; charset=utf-8" },
            }),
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
                    trip_count: 1,
                    gmv: { amount_minor: 10000, currency: "TWD" },
                    share_total: { amount_minor: 1000, currency: "TWD" },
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
        "http://127.0.0.1:4004/control-plane-proxy/platform-earnings/summary?driverId=drv-demo-001":
          () =>
            new Response(JSON.stringify({ data: { gross_minor: 50000 } }), {
              status: 200,
            }),
        "http://127.0.0.1:4004/control-plane-proxy/platform-earnings/by-platform?driverId=drv-demo-001":
          () =>
            new Response(JSON.stringify({ data: { items: [] } }), {
              status: 200,
            }),
        "http://127.0.0.1:4004/control-plane-proxy/driver-statements": () =>
          new Response(
            JSON.stringify({
              data: {
                items: [
                  {
                    statement_id: "stmt-1",
                    gross_minor: 50000,
                    fee_minor: 5000,
                    net_payout_minor: 45000,
                  },
                ],
              },
            }),
            { status: 200 },
          ),
        "http://127.0.0.1:4004/control-plane-proxy/driver-statements/stmt-1":
          () =>
            new Response(
              JSON.stringify({
                data: {
                  statement_id: "stmt-1",
                  artifact_url: driverSignedUrl,
                  artifact_download_metadata: {
                    manifest_hash: driverPdfDigest,
                  },
                },
              }),
              { status: 200 },
            ),
        [`http://127.0.0.1:4001/api${driverSignedUrl}`]: (init) => {
          const auth = new Headers(init?.headers).get("authorization");
          if (auth) return new Response("", { status: 403 });
          return new Response(driverPdfBytes, {
            status: 200,
            headers: { "content-type": "application/pdf" },
          });
        },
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
      apiIdToken: "should-not-be-sent-on-public-routes",
      opsIdToken: "ops-id-tok",
      tenantAdminToken: "admin-tok",
      tenantOpsToken: "ops-tok",
      secretNames: ["drts-dev-psp-merchant-id"],
    };

    const ok = await runFinishLineAcceptance(config, makeRoutes(SHA_A));
    expect(ok.overallPassed).toBe(true);
    expect(ok.f02_f03_readback.activeProviders).toEqual(["email", "phone"]);
    expect(ok.f11_driver_earnings_statements.status).toBe("passed");
    expect(ok.f11_driver_earnings_statements.mode).toBe("ops_proxy");
    expect(ok.f11_driver_earnings_statements.artifactDownload).toMatchObject({
      httpStatus: 200,
      ok: true,
      manifestHashMatch: true,
    });
    expect(JSON.stringify(ok)).not.toContain("sig=");
    expect(ok.f14_statement_reconciliation.bank.status).toBe("passed");
    expect(ok.f14_statement_reconciliation.channel.status).toBe("passed");
    expect(ok.f18_isolation.ok).toBe(true);

    const drifted = await runFinishLineAcceptance(config, makeRoutes(SHA_B));
    expect(drifted.overallPassed).toBe(false);
    expect(drifted.runtimeBinding.drifted).toBe(true);
  });
});
