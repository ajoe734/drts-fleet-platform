import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { expect, test } from "@playwright/test";
import type { SrLiveFinanceRequiredAcceptanceKey } from "./evidence";
import type { SrLiveFinanceLoadResult } from "./load-evidence";

/**
 * Acceptance entry for parent task SR-LIVE-FINANCE-001 (one case per required
 * acceptance key). Offline: it only reads submitted evidence files.
 *
 *   DRTS_LIVE_FINANCE_EVIDENCE_PATH   de-identified evidence bundle (JSON), the
 *                                     unpacked artifact directory of one ECPay
 *                                     Stage run, or a single receipt of it
 *   DRTS_LIVE_FINANCE_CANDIDATE_SHA   candidate SHA, supplied independently of
 *                                     the bundle (or CANDIDATE_SHA)
 *
 * Missing or rejected evidence fails; nothing is skipped. A bundle that only
 * passes offline correlation is reported as `offline_correlation_only` and also
 * fails. Failure output holds codes and acceptance keys only.
 *
 * `evidence.ts` reaches Nest parameter decorators, which this suite's shared
 * Playwright config cannot compile, so `load-evidence.ts` runs under tsx in a
 * child process and only its types are imported here.
 */
const REQUIRED_KEYS = [
  "authorized_financial_sandbox",
  "issuer_eligibility_receipts",
  "payment_recovery_reconciliation",
  "live_candidate_sha",
] as const satisfies readonly SrLiveFinanceRequiredAcceptanceKey[];

const REPO_ROOT = path.resolve(__dirname, "../../../..");
const LOADER_PATH = path.join(__dirname, "load-evidence.ts");
const LOADER_TIMEOUT_MS = 25_000;
// Mirrors NOT_ACCEPTED_EXIT_CODE; importing it would load evidence.ts here.
const NOT_ACCEPTED_EXIT_CODE = 3;

function evaluateInChildProcess(): SrLiveFinanceLoadResult {
  // tsx applies compiler options only to files matched by `include`, and the
  // root tsconfig does not cover the API sources that need the decorators.
  const tsconfigPath = test.info().outputPath("loader.tsconfig.json");
  mkdirSync(path.dirname(tsconfigPath), { recursive: true });
  writeFileSync(
    tsconfigPath,
    JSON.stringify({
      extends: path.join(REPO_ROOT, "tsconfig.json"),
      include: ["apps/api/src", "packages/*/src", "tests/e2e"].map((dir) =>
        path.join(REPO_ROOT, dir, "**/*.ts"),
      ),
    }),
  );

  const tsxUrl = pathToFileURL(createRequire(__filename).resolve("tsx")).href;
  const child = spawnSync(process.execPath, ["--import", tsxUrl, LOADER_PATH], {
    encoding: "utf8",
    env: { ...process.env, TSX_TSCONFIG_PATH: tsconfigPath },
    timeout: LOADER_TIMEOUT_MS,
    maxBuffer: 4 * 1024 * 1024,
  });

  // A crash is a broken harness, not missing evidence. Child stderr is not
  // repeated because it is not limited to codes.
  if (child.status !== 0 && child.status !== NOT_ACCEPTED_EXIT_CODE) {
    throw new Error(
      `loader_process_failed exit=${child.status} signal=${child.signal}`,
    );
  }
  let result: SrLiveFinanceLoadResult;
  try {
    result = JSON.parse(child.stdout) as SrLiveFinanceLoadResult;
  } catch {
    throw new Error("loader_output_invalid");
  }
  if (result.passed !== (child.status === 0)) {
    throw new Error("loader_exit_code_mismatch");
  }
  return result;
}

/** Lists each kind of evidence, because one gate can cover several of them. */
function describeItems(
  key: SrLiveFinanceRequiredAcceptanceKey,
  { items }: SrLiveFinanceLoadResult,
): string[] {
  if (key === "issuer_eligibility_receipts") {
    return [`issuer eligibility: ${items.issuerEligibility}`];
  }
  if (key !== "payment_recovery_reconciliation") {
    return [];
  }
  return [
    ...Object.entries(items.scenarios).map(([scenario, { status, codes }]) =>
      [
        `scenario ${scenario}: ${status}`,
        ...codes.map((code) => `    - ${code}`),
      ].join("\n  "),
    ),
    `payment recovery: ${items.paymentRecovery}`,
    `refund: ${items.refund}`,
    `ERP reconciliation: ${items.erpReconciliation}`,
  ];
}

test.describe("SR-LIVE-FINANCE-001 live finance acceptance", () => {
  for (const key of REQUIRED_KEYS) {
    test(`${key}: accepts only a real receipt bound to the candidate SHA`, () => {
      const result = evaluateInChildProcess();
      const gate = result.gates[key];
      const summary = [
        `${key}: ${gate.status} (state: ${result.state})`,
        ...describeItems(key, result).map((item) => `  * ${item}`),
        ...gate.codes.map((code) => `  - ${code}`),
      ].join("\n");

      expect(gate.status, summary).toBe("satisfied");
      // One accepted key never counts while the same bundle is otherwise
      // rejected or incomplete.
      expect(result.rejectionCodes, summary).toEqual([]);
      expect(result.missingEvidence, summary).toEqual([]);
      expect(result.passed, summary).toBe(true);
    });
  }
});
