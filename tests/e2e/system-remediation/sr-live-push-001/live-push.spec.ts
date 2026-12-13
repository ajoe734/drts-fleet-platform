import { expect, test } from "@playwright/test";
import {
  loadAndEvaluateLayerFromEnv,
  type LayerEvaluationResult,
} from "./evidence";

/**
 * Playwright acceptance specification for parent task SR-LIVE-PUSH-001:
 *   - Layer B: Real partner HTTPS endpoint, matching partner_ack_v1, durable outbox readback
 *   - Layer C: Native app background & cold-start real-device delivery, click fresh handoff, C-4 security
 *
 * Rules (SR-LIVE-PUSH-001 / SR-LIVE-PUSH-001.md):
 *   - Never skip when authorization or real receipts are missing; missing evidence fails non-zero
 *     while preserving explicit `unverified` state (`proof: null`).
 *   - `loadAndEvaluateLayerFromEnv` runs strictly in live mode: requires independent
 *     `DRTS_LIVE_PUSH_CANDIDATE_SHA` (or `CANDIDATE_SHA`), rejects synthetic offline fixtures,
 *     rejects Layer A controlled receivers, and never echoes prohibited values in summaries.
 *   - Real endpoint, real device, formal receipts, and same-SHA live execution remain on
 *     parent task `SR-LIVE-PUSH-001`.
 */

function formatFailureSummary<T>(result: LayerEvaluationResult<T>): string {
  return JSON.stringify({
    layer: result.layer,
    state: result.state,
    passed: result.passed,
    hasProof: result.proof !== null,
    missingRequirements: result.missingRequirements,
    // Field paths can contain arbitrary keys from the submitted JSON.
    reasons: result.reasons.map(({ layer, code }) => ({ layer, code })),
  });
}

test.describe("SR-LIVE-PUSH-001 Layer B: Real Partner HTTPS Endpoint, Matching ACK & Durable Outbox", () => {
  test("B: verifies candidate-bound authorized partner endpoint, matching partner_ack_v1, durable outbox readback, and excluded non-partner channels", () => {
    const result = loadAndEvaluateLayerFromEnv("B", process.env);
    const summary = formatFailureSummary(result);

    expect(result.state, summary).toBe("verified");
    expect(result.passed, summary).toBe(true);
    expect(result.proof, summary).not.toBeNull();
    expect(result.proof?.targetStatus, summary).toBe(
      "partner_endpoint_verified",
    );
    expect(result.missingRequirements, summary).toEqual([]);
    expect(result.reasons, summary).toEqual([]);
  });
});

test.describe("SR-LIVE-PUSH-001 Layer C: Native App Real-Device Delivery & Click Fresh Handoff", () => {
  test("C: verifies candidate-bound authorized native device background/cold-start delivery, click fresh handoff, and negative security boundaries", () => {
    const result = loadAndEvaluateLayerFromEnv("C", process.env);
    const summary = formatFailureSummary(result);

    expect(result.state, summary).toBe("verified");
    expect(result.passed, summary).toBe(true);
    expect(result.proof, summary).not.toBeNull();
    expect(result.proof?.targetStatus, summary).toBe("pilot_ready");
    expect(result.missingRequirements, summary).toEqual([]);
    expect(result.reasons, summary).toEqual([]);
  });
});
