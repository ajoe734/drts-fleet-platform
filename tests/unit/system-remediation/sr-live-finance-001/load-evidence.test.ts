import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { deriveEcpayMerchantTradeNo } from "../../../../apps/api/src/modules/passenger-app/payment/ecpay-cipher";
import { captureDisposition } from "../../../../apps/api/src/modules/passenger-app/payment/payment-capture.policy";
import {
  PAX_PSP_STAGE_RECEIPT_SCHEMA,
  PAX_STAGE_CAPTURE_POLICY,
  SR_LIVE_FINANCE_EVIDENCE_SCHEMA,
  SR_LIVE_FINANCE_PARENT_TASK_ID,
  SR_LIVE_FINANCE_PAYMENT_SCENARIOS,
  SR_LIVE_FINANCE_REQUIRED_ACCEPTANCE_KEYS,
  type PaymentScenarioReceipt,
  type SrLiveFinanceEvidenceBundle,
  type SrLiveFinancePaymentScenario,
} from "../../../e2e/system-remediation/sr-live-finance-001/evidence";
import {
  loadAndEvaluateFinanceEvidenceFromEnv,
  type SrLiveFinanceLoadResult,
} from "../../../e2e/system-remediation/sr-live-finance-001/load-evidence";

const REPO_ROOT = path.resolve(__dirname, "../../../..");
const CANDIDATE_SHA = "a".repeat(40);
const OTHER_SHA = "b".repeat(40);
const RUN_ID = "10000000001";
const KEYS = SR_LIVE_FINANCE_REQUIRED_ACCEPTANCE_KEYS;

const ORDER_IDS: Record<SrLiveFinancePaymentScenario, string> = {
  success: "00000000-0000-4000-8000-000000000101",
  declined: "00000000-0000-4000-8000-000000000102",
  timeout: "00000000-0000-4000-8000-000000000103",
  duplicate_callback: "00000000-0000-4000-8000-000000000104",
};

let workDir: string;
beforeAll(() => {
  workDir = mkdtempSync(path.join(tmpdir(), "sr-live-finance-load-"));
});
afterAll(() => {
  rmSync(workDir, { recursive: true, force: true });
});

function sha12(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex").slice(0, 12);
}

function buildReceipt(
  scenario: SrLiveFinancePaymentScenario,
): PaymentScenarioReceipt {
  const orderId = ORDER_IDS[scenario];
  const paymentId = `pax-payment:${orderId}`;
  const captureKey = `pax:capture:${orderId}`;
  const captured = scenario === "success" || scenario === "duplicate_callback";
  const captureRef = captured ? sha12(`capture:${orderId}`) : null;
  const ledgerStatus = captured
    ? "captured"
    : scenario === "timeout"
      ? "failed"
      : captureDisposition(PAX_STAGE_CAPTURE_POLICY, {
          result: {
            status: "failed",
            error: "card_declined",
            retryable: false,
          },
          attemptCount: 1,
          readbackCount: 0,
          now: new Date(0),
        }).status;
  const outcome = {
    success: { status: "completed", errorCode: null, next: null },
    duplicate_callback: { status: "completed", errorCode: null, next: null },
    declined: { status: "failed", errorCode: "card_declined", next: null },
    timeout: { status: "unknown", errorCode: "unknown", next: "readback" },
  } as const;

  return {
    schema: PAX_PSP_STAGE_RECEIPT_SCHEMA,
    candidateSha: CANDIDATE_SHA,
    scenario,
    ...(scenario === "timeout"
      ? { timeoutResolution: "unresolved_readback_pending" as const }
      : {}),
    productOrder: {
      orderId,
      paymentId,
      paymentMethodId: "00000000-0000-4000-8000-000000000022",
      cardLast4: "2222",
      currency: "TWD",
      amountMinor: 8500,
      amountTwd: 85,
      captureIdempotencyKey: captureKey,
    },
    callbackDelivery: {
      mode: "runner_intercepted_browser_order_result_forwarded_to_mounted_controller",
      fabricatedCallbackUsed: false,
      verifiedByProductController: true,
      forwardedControllerHttpStatus: 200,
      diagDecryptOk: true,
      diagMerchantIdMatches: true,
      merchantMemberIdMatches: true,
      replayCount: scenario === "duplicate_callback" ? 2 : captured ? 1 : 0,
      bindingCallbackReplayIdempotent: true,
      pspTokensRowCountAfterReplay: 1,
      captureReplayZeroExtraPspCalls: true,
    },
    paymentOutcome: {
      status: outcome[scenario].status,
      errorCode: outcome[scenario].errorCode,
      providerCaptureRef_sha12: captureRef,
      merchantTradeNo_sha12: sha12(deriveEcpayMerchantTradeNo(captureKey)),
      tradeNo_sha12: scenario === "timeout" ? null : sha12(`trade:${orderId}`),
      attemptCount: 1,
      readbackCount: 0,
      nextOperation: outcome[scenario].next,
    },
    dualLedger: {
      chargeRecord: {
        orderId,
        paymentId,
        status: ledgerStatus,
        amountMinor: 8500,
        providerCaptureRef_sha12: captureRef,
        rowCount: 1,
        idempotencyKey: captureKey,
        idempotencyOutcome: captured
          ? "completed"
          : scenario === "timeout"
            ? "unknown"
            : "failed",
      },
      billingPayment: {
        orderId,
        paymentId,
        status: ledgerStatus,
        amountMinor: 8500,
        providerPaymentRef_sha12: captureRef,
        rowCount: 1,
      },
      electronicReceipt: captured
        ? {
            verified: true,
            orderId,
            receiptHtmlContainsMaskedCard: true,
            receiptPdfMagicHeader: "%PDF-1.7",
          }
        : { verified: false, orderId },
    },
  };
}

/**
 * Invented values in the shape of a complete live submission. It carries no
 * synthetic marker, so it is the control that isolates each negative case.
 */
function buildLiveShapedBundle(): SrLiveFinanceEvidenceBundle {
  return {
    schema: SR_LIVE_FINANCE_EVIDENCE_SCHEMA,
    parentTaskId: SR_LIVE_FINANCE_PARENT_TASK_ID,
    candidateSha: CANDIDATE_SHA,
    evidenceOrigin: "live_sandbox_run",
    sandboxAuthorization: {
      authorized: true,
      isolatedSandbox: true,
      productionMoneyForbidden: true,
      environmentMode: "stage",
      serverType: "Stage",
      sandboxFlag: true,
      provider: "ecpay",
      authorizationRef: "ecpay-stage-grant-001",
      authorizationSource: "explicit_grant",
      candidateSha: CANDIDATE_SHA,
      runUrl: `https://github.com/ajoe734/drts-fleet-platform/actions/runs/${RUN_ID}`,
      runId: RUN_ID,
    },
    scenarios: SR_LIVE_FINANCE_PAYMENT_SCENARIOS.map(buildReceipt),
    issuerEligibility: null,
    paymentRecovery: null,
    refundRecord: null,
    erpReconciliation: null,
  };
}

let fileCounter = 0;
function writeEvidence(content: unknown): string {
  fileCounter += 1;
  const file = path.join(workDir, `evidence-${fileCounter}.json`);
  writeFileSync(
    file,
    typeof content === "string" ? content : JSON.stringify(content),
  );
  return file;
}

function load(
  evidencePath: string | undefined,
  sha: string | undefined,
): SrLiveFinanceLoadResult {
  return loadAndEvaluateFinanceEvidenceFromEnv({
    ...(evidencePath ? { DRTS_LIVE_FINANCE_EVIDENCE_PATH: evidencePath } : {}),
    ...(sha ? { DRTS_LIVE_FINANCE_CANDIDATE_SHA: sha } : {}),
  } as NodeJS.ProcessEnv);
}

function expectNothingAccepted(result: SrLiveFinanceLoadResult): void {
  expect(result.passed).toBe(false);
  expect(result.state).not.toBe("live_accepted");
  expect(Object.keys(result.gates).sort()).toEqual([...KEYS].sort());
  for (const key of KEYS) {
    expect(result.gates[key].status).not.toBe("satisfied");
    expect(result.gates[key].codes.length).toBeGreaterThan(0);
  }
}

describe("SR-LIVE-FINANCE-001-DEV-2 evidence loader: input", () => {
  it("lists what every acceptance key is missing when neither input is provided", () => {
    const result = load(undefined, undefined);

    expectNothingAccepted(result);
    expect(result.state).toBe("missing_input");
    expect(result.inputCodes).toEqual([
      "evidence_path_not_provided",
      "candidate_sha_not_provided",
    ]);
    for (const key of KEYS) {
      expect(result.gates[key].status).toBe("missing_evidence");
      expect(result.gates[key].codes).toEqual(
        expect.arrayContaining(result.inputCodes),
      );
    }
    expect(result.gates.authorized_financial_sandbox.codes).toContain(
      "missing_sandbox_authorization",
    );
    expect(result.gates.issuer_eligibility_receipts.codes).toContain(
      "issuer_eligibility_receipt_missing",
    );
    expect(result.gates.payment_recovery_reconciliation.codes).toEqual(
      expect.arrayContaining([
        "missing_scenario:success",
        "missing_scenario:declined",
        "missing_scenario:timeout",
        "missing_scenario:duplicate_callback",
        "payment_recovery_receipt_missing",
        "erp_reconciliation_receipt_missing",
      ]),
    );
    expect(result.gates.live_candidate_sha.codes).toContain(
      "external_live_run_sha_unverified_offline",
    );
  });

  it("lists every item separately, with and without submitted scenarios", () => {
    const categories = {
      issuerEligibility: "missing_issuer_contract_or_evidence",
      paymentRecovery: "missing_payment_recovery_evidence",
      refund: "not_recorded",
      erpReconciliation: "missing_erp_contract_or_receipt",
    };
    const nothing = load(undefined, undefined).items;
    const bundle = load(writeEvidence(buildLiveShapedBundle()), CANDIDATE_SHA);

    expect(nothing).toMatchObject(categories);
    expect(bundle.items).toMatchObject(categories);
    for (const scenario of SR_LIVE_FINANCE_PAYMENT_SCENARIOS) {
      expect(nothing.scenarios[scenario]).toEqual({
        status: "missing",
        codes: [`missing_scenario:${scenario}`],
      });
      expect(bundle.items.scenarios[scenario]).toEqual({
        status: "correlated_offline",
        codes: [],
      });
    }
  });

  it("reports only the missing file when the candidate SHA is provided", () => {
    for (const [file, code] of [
      [undefined, "evidence_path_not_provided"],
      [path.join(workDir, "absent.json"), "evidence_file_not_found"],
    ] as const) {
      const result = load(file, CANDIDATE_SHA);
      expectNothingAccepted(result);
      expect(result.state).toBe("missing_input");
      expect(result.inputCodes).toEqual([code]);
      expect(result.gates.live_candidate_sha.codes).not.toContain(
        "cross_version_candidate_sha_mismatch",
      );
    }
  });

  it("never falls back to the candidate SHA stated inside the evidence file", () => {
    const file = writeEvidence(buildLiveShapedBundle());
    const result = load(file, undefined);

    expectNothingAccepted(result);
    expect(result.state).toBe("missing_input");
    expect(result.inputCodes).toEqual(["candidate_sha_not_provided"]);
    for (const key of KEYS) {
      expect(result.gates[key].codes).toContain("candidate_sha_not_provided");
    }
  });

  it("accepts CANDIDATE_SHA as the source but rejects a conflicting or short SHA", () => {
    const file = writeEvidence(buildLiveShapedBundle());
    const env = (values: Record<string, string>) =>
      loadAndEvaluateFinanceEvidenceFromEnv({
        DRTS_LIVE_FINANCE_EVIDENCE_PATH: file,
        ...values,
      } as unknown as NodeJS.ProcessEnv);

    expect(env({ CANDIDATE_SHA }).inputCodes).toEqual([]);
    expect(env({ CANDIDATE_SHA }).state).toBe("offline_correlation_only");

    const conflict = env({
      DRTS_LIVE_FINANCE_CANDIDATE_SHA: CANDIDATE_SHA,
      CANDIDATE_SHA: OTHER_SHA,
    });
    expectNothingAccepted(conflict);
    expect(conflict.state).toBe("rejected");
    expect(conflict.inputCodes).toEqual(["candidate_sha_conflict"]);

    const short = env({ CANDIDATE_SHA: CANDIDATE_SHA.slice(0, 12) });
    expectNothingAccepted(short);
    expect(short.state).toBe("rejected");
    expect(short.inputCodes).toEqual(["candidate_sha_invalid_format"]);
  });

  it("rejects unreadable, unparsable and non-object files without quoting them", () => {
    const marker = "do-not-echo-this-text";
    // A directory in place of a receipt file fails to read for every user.
    const unreadable = path.join(workDir, "unreadable-run");
    mkdirSync(path.join(unreadable, "evidence.json"), { recursive: true });
    const cases = [
      [unreadable, "evidence_file_unreadable"],
      [writeEvidence(`${marker} {`), "evidence_json_invalid"],
      // Deep nesting overflows the evaluator's recursive scan.
      [
        writeEvidence(`${'{"a":'.repeat(50_000)}1${"}".repeat(50_000)}`),
        "evidence_evaluation_failed",
      ],
    ] as const;
    for (const [file, code] of cases) {
      const result = load(file, CANDIDATE_SHA);
      expectNothingAccepted(result);
      expect(result.state).toBe("rejected");
      expect(result.inputCodes).toEqual([code]);
      expect(JSON.stringify(result)).not.toContain(marker);
    }

    for (const root of [[marker], marker, null]) {
      const result = load(writeEvidence(JSON.stringify(root)), CANDIDATE_SHA);
      expectNothingAccepted(result);
      expect(result.state).toBe("rejected");
      expect(result.rejectionCodes).toContain("invalid_bundle_structure");
      expect(JSON.stringify(result)).not.toContain(marker);
    }
  });
});

describe("SR-LIVE-FINANCE-001-DEV-2 evidence loader: rejected evidence", () => {
  it("rejects synthetic evidence even when its offline correlation is complete", () => {
    const result = load(
      writeEvidence({
        ...buildLiveShapedBundle(),
        evidenceOrigin: "synthetic_offline_fixture",
      }),
      CANDIDATE_SHA,
    );

    expectNothingAccepted(result);
    expect(result.state).toBe("rejected");
    expect(result.rejectionCodes).toEqual([
      "synthetic_data_cannot_satisfy_live_acceptance",
    ]);
    for (const key of KEYS) {
      expect(result.gates[key].status).toBe("rejected");
      expect(result.gates[key].codes).toContain(
        "synthetic_data_cannot_satisfy_live_acceptance",
      );
    }
  });

  it("rejects evidence recorded for another candidate SHA", () => {
    const file = writeEvidence(buildLiveShapedBundle());
    expect(load(file, CANDIDATE_SHA).rejectionCodes).toEqual([]);

    const result = load(file, OTHER_SHA);
    expectNothingAccepted(result);
    expect(result.state).toBe("rejected");
    expect(result.rejectionCodes).toEqual([
      "cross_version_candidate_sha_mismatch",
    ]);
    expect(result.gates.live_candidate_sha.status).toBe("rejected");
    expect(result.gates.live_candidate_sha.codes).toContain(
      "cross_version_candidate_sha_mismatch",
    );
    expect(JSON.stringify(result)).not.toContain(CANDIDATE_SHA);
    expect(JSON.stringify(result)).not.toContain(OTHER_SHA);
  });

  it.each([
    ["card number", "note", "4000 0000 0000 0002"],
    ["bearer token", "note", "Bearer abcdefghijklmnopqrstuvwxyz012345"],
    ["secret field", "HashKey", "not-a-real-hash-key"],
    ["phone number", "note", "0912345678"],
  ])("rejects a %s without repeating it", (_label, field, value) => {
    const result = load(
      writeEvidence({ ...buildLiveShapedBundle(), [field]: value }),
      CANDIDATE_SHA,
    );

    expectNothingAccepted(result);
    expect(result.state).toBe("rejected");
    expect(result.rejectionCodes).toEqual(["deidentification_leak_detected"]);
    for (const key of KEYS) {
      expect(result.gates[key].status).toBe("rejected");
      expect(result.gates[key].codes).toContain(
        "deidentification_leak_detected",
      );
    }
    expect(JSON.stringify(result)).not.toContain(value);
  });
});

describe("SR-LIVE-FINANCE-001-DEV-2 evidence loader: offline correlation is not live acceptance", () => {
  it("keeps all four keys open when only offline correlation passes", () => {
    const result = load(writeEvidence(buildLiveShapedBundle()), CANDIDATE_SHA);

    expectNothingAccepted(result);
    expect(result.inputCodes).toEqual([]);
    expect(result.rejectionCodes).toEqual([]);
    expect(result.state).toBe("offline_correlation_only");
    for (const key of KEYS) {
      expect(result.gates[key].status).toBe("missing_evidence");
    }
  });

  // Minimal reproduction reported to SR-LIVE-FINANCE-001: every section is filled
  // in and nothing is rejected, yet evidence.ts always adds the five codes below,
  // so genuine receipts cannot pass either until it gains a live path.
  it("shows that a complete submission still cannot satisfy the current evaluator", () => {
    const orderId = ORDER_IDS.success;
    const result = load(
      writeEvidence({
        ...buildLiveShapedBundle(),
        issuerEligibility: {
          candidateSha: CANDIDATE_SHA,
          orderId,
          adapterCode: "contracted-issuer-adapter",
          verificationStatus: "eligible",
          decisionSource: "issuer_realtime",
          verificationReasonCode: "ISSUER_CONFIRMED",
          issuerAuthorizationRef_sha12: sha12("issuer-ref"),
          referenceTokenHash: null,
          upstreamHttpStatus: 200,
          issuerVendorContractStatus: "contracted_and_verified",
          liveUpstreamConfirmed: true,
        },
        paymentRecovery: {
          candidateSha: CANDIDATE_SHA,
          orderId: ORDER_IDS.timeout,
          paymentId: `pax-payment:${ORDER_IDS.timeout}`,
          action: "retry_capture",
          idempotencyKey: `retry-${ORDER_IDS.timeout}`,
          providerAdapterName: "contracted-psp-retry",
          pspContractProvisioned: true,
          httpStatus: 201,
          resultStatus: "completed",
          errorCode: null,
          resultingLedgerStatus: "captured",
          providerCaptureRef_sha12: sha12("retry-capture-ref"),
          idempotentReplayVerified: true,
        },
        erpReconciliation: {
          kind: "external_erp_receipt",
          candidateSha: CANDIDATE_SHA,
          orderId,
          erpContractStatus: "contracted_and_verified",
          erpSystemContractRef: "erp-contract-001",
          reconciliationReceiptRef_sha12: sha12("erp-ref"),
          ledgerConsistent: true,
        },
      } satisfies SrLiveFinanceEvidenceBundle),
      CANDIDATE_SHA,
    );

    expect(result.rejectionCodes).toEqual([]);
    expect(result.gates.authorized_financial_sandbox.codes).toEqual([
      "external_live_sandbox_authorization_unverified_offline",
    ]);
    expect(result.gates.live_candidate_sha.codes).toEqual([
      "external_live_run_sha_unverified_offline",
    ]);
    expect(result.gates.issuer_eligibility_receipts.codes).toEqual([
      "issuer_vendor_contract_undefined_in_repo",
    ]);
    expect(result.gates.payment_recovery_reconciliation.codes).toEqual([
      "retry_capture_psp_provider_not_provisioned",
      "erp_provider_contract_undefined_in_repo",
    ]);
    expectNothingAccepted(result);
  });
});

describe("SR-LIVE-FINANCE-001-DEV-2 acceptance entry", () => {
  interface PlaywrightJsonReport {
    config: { metadata: Record<string, unknown> };
    errors: unknown[];
    stats: { expected: number; skipped: number; unexpected: number };
  }

  // With GITHUB_ACTIONS set, Playwright fetches the PR base and copies the whole
  // PR diff into the JSON report. That diff can contain this file, so the
  // "output must not contain" checks below would match their own source.
  function runAcceptanceEntry(env: Record<string, string>) {
    const cli = createRequire(import.meta.url).resolve("@playwright/test/cli");
    const inherited = Object.fromEntries(
      Object.entries(process.env).filter(
        ([name]) =>
          !name.startsWith("DRTS_LIVE_FINANCE_") &&
          name !== "CANDIDATE_SHA" &&
          name !== "GITHUB_ACTIONS",
      ),
    );
    const child = spawnSync(
      process.execPath,
      [
        cli,
        "test",
        "-c",
        "playwright.system-remediation.config.ts",
        "sr-live-finance-001/live-finance.spec.ts",
        "--reporter=json",
        "--workers=2",
        `--output=${path.join(workDir, "playwright-output")}`,
      ],
      {
        cwd: REPO_ROOT,
        encoding: "utf8",
        env: { ...inherited, ...env } as NodeJS.ProcessEnv,
        timeout: 110_000,
        maxBuffer: 16 * 1024 * 1024,
      },
    );
    const report = JSON.parse(child.stdout) as PlaywrightJsonReport;
    expect(Object.keys(report.config.metadata)).not.toContain("gitDiff");
    return {
      exitCode: child.status,
      output: `${child.stdout}\n${child.stderr}`,
      report,
    };
  }

  it("fails all four cases with codes, skipping none, when no input is provided", () => {
    const { exitCode, output, report } = runAcceptanceEntry({});

    expect(exitCode).toBe(1);
    expect(report.errors).toEqual([]);
    expect(report.stats).toMatchObject({
      expected: 0,
      skipped: 0,
      unexpected: 4,
    });
    for (const key of KEYS) {
      expect(output).toContain(
        `${key}: missing_evidence (state: missing_input)`,
      );
    }
    expect(output).toContain("evidence_path_not_provided");
    expect(output).toContain("candidate_sha_not_provided");
    expect(output).not.toMatch(/loader_|SyntaxError|Cannot find module/);
  }, 120_000);

  it("fails all four cases when only offline correlation passes", () => {
    const { exitCode, output, report } = runAcceptanceEntry({
      DRTS_LIVE_FINANCE_EVIDENCE_PATH: writeEvidence(buildLiveShapedBundle()),
      DRTS_LIVE_FINANCE_CANDIDATE_SHA: CANDIDATE_SHA,
    });

    expect(exitCode).toBe(1);
    expect(report.stats).toMatchObject({
      expected: 0,
      skipped: 0,
      unexpected: 4,
    });
    for (const key of KEYS) {
      expect(output).toContain(
        `${key}: missing_evidence (state: offline_correlation_only)`,
      );
    }
    expect(output).not.toContain("live_accepted");
  }, 120_000);

  it("fails all four cases for a leaking file without repeating its content", () => {
    const planted = ["4000 0000 0000 0002", "planted-evidence-value"];
    const file = writeEvidence({
      ...buildLiveShapedBundle(),
      note: planted[0],
      remark: planted[1],
    });
    const { exitCode, output, report } = runAcceptanceEntry({
      DRTS_LIVE_FINANCE_EVIDENCE_PATH: file,
      DRTS_LIVE_FINANCE_CANDIDATE_SHA: CANDIDATE_SHA,
    });

    expect(exitCode).toBe(1);
    expect(report.stats).toMatchObject({
      expected: 0,
      skipped: 0,
      unexpected: 4,
    });
    for (const key of KEYS) {
      expect(output).toContain(`${key}: rejected (state: rejected)`);
    }
    expect(output).toContain("deidentification_leak_detected");
    for (const value of [...planted, file, ORDER_IDS.success, CANDIDATE_SHA]) {
      expect(output).not.toContain(value);
    }
  }, 120_000);
});
