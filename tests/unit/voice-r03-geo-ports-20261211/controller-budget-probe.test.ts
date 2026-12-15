import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import type { VoiceToolExecutionResult } from "@drts/contracts";
import { createControllerBudgetProbe } from "./controller-budget-probe";

function expectCandidates(results: VoiceToolExecutionResult[]) {
  expect(results).toHaveLength(4);
  for (const [index, result] of results.entries()) {
    expect(result).toMatchObject({
      tool: "resolve_location",
      outcome: "needs_input",
      correlation_ref: `execution_${index + 1}`,
      data: {
        field: "dropoff",
        candidates: [{ candidate_ref: expect.any(String), label: "測試大樓" }],
      },
    });
  }
}

describe("R03 resolve_location without budget storage", () => {
  it("rejects a different trusted session before any geo request", async () => {
    const probe = createControllerBudgetProbe();
    await expect(probe.search(0, 1, randomUUID())).rejects.toThrow(
      /^voice_session_mismatch$/,
    );
    expect(probe.observe()).toMatchObject({
      requests: 0,
      searches: 0,
      posts: 0,
      withTransaction: 0,
    });
  });

  it("keeps all candidates and blocks SearchDestinations with an explicit call budget", async () => {
    const probe = createControllerBudgetProbe();
    expectCandidates(await probe.explicitBudgetControl());
    expect(probe.observe()).toEqual({
      requests: 4,
      searches: 4,
      posts: 0,
      withTransaction: 4,
      limit: 3,
    });
  });
});
