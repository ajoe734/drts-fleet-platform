/**
 * SR-LIVE-FINANCE-001-DEV-4 — declined, timeout and duplicate-callback receipts
 * from ECPay Stage, on the same candidate and run as the success receipt of
 * `ecpay-stage-sandbox.spec.ts`.
 *
 * Each scenario binds its own card for its own synthetic passenger, books its
 * own ride and is charged through the product. The flow is in
 * `product-order-harness.ts` (`runStageScenario`), where vitest rehearses the
 * same code against a simulated ECPay.
 *
 * - declined: ECPay documents no test card that binds and then refuses a charge
 *   (https://developers.ecpay.com.tw/35542/), so the card is removed at ECPay
 *   after booking. The receipt says the refusal comes from that removal and not
 *   from an issuer.
 * - timeout: the charge request reaches ECPay and its answer arrives, then the
 *   test drops it and reports a timeout to the product. The product resolves the
 *   charge with its own QueryTrade schedule.
 * - duplicate_callback: ECPay's signed 3DS result is sent twice more to both the
 *   order-result and the callback endpoint, and the trip-completed event is
 *   replayed.
 *
 * Every scenario writes its receipt before its test can fail, and a failing
 * scenario does not stop the next one. None of these receipts satisfies a
 * finance acceptance key by itself.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { expect, test } from "@playwright/test";
import {
  EVIDENCE_DIR,
  STAGE_SCENARIOS,
  STAGE_TEST_CARD,
  crossCheckStageReceipts,
  maskInLog,
  scenarioReceiptFileName,
  writeScenarioReceipt,
} from "./evidence";
import { bindStageCardInBrowser } from "./harness";
import {
  openStageFlow,
  runStageScenario,
  stageRunSettingsFromEnv,
} from "./product-order-harness";

test.describe.configure({ mode: "default", retries: 0 });

for (const scenario of STAGE_SCENARIOS) {
  const label = scenario.replaceAll("_", "-");
  test(`ECPay Stage scenario: ${scenario}`, async ({ page }) => {
    const flow = await openStageFlow({
      taskId: "SR-LIVE-FINANCE-001-DEV-4",
      settings: stageRunSettingsFromEnv(),
      passengerEmail: `pax-psp-sandbox-${label}@example.com`,
      expect,
      runStep: (name, body) => test.step(name, body),
      scenario,
    });
    const { receipt, flowError } = await runStageScenario(flow, scenario, () =>
      bindStageCardInBrowser(flow, {
        page,
        expect,
        screenshotPrefix: `${label}-`,
      }),
    );
    expect(
      writeScenarioReceipt(flow.redactor, receipt, flowError),
      `see ${scenarioReceiptFileName(scenario)}`,
    ).toEqual([]);
  });
}

test("ECPay Stage receipts belong to separate payments of one candidate and run", () => {
  const { candidateSha, runId } = stageRunSettingsFromEnv();
  const files = [
    "evidence.json",
    ...STAGE_SCENARIOS.map(scenarioReceiptFileName),
  ];
  const receipts = Object.fromEntries(
    files.map((file): [string, unknown] => {
      try {
        const content = readFileSync(path.join(EVIDENCE_DIR, file), "utf8");
        return [file, JSON.parse(content)];
      } catch {
        return [file, null];
      }
    }),
  );
  expect(crossCheckStageReceipts(receipts, { candidateSha, runId })).toEqual(
    [],
  );
});

maskInLog(STAGE_TEST_CARD.number);
