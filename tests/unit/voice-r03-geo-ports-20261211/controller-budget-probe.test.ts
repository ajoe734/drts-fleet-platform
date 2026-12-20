import { describe, expect, it } from "vitest";
import type { VoiceToolExecutionResult } from "@drts/contracts";
import {
  createControllerBudgetProbe,
  runControllerBudgetProbe,
} from "./controller-budget-probe";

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
  it("rejects another call's route or trusted session before any geo request", async () => {
    const first = createControllerBudgetProbe();
    const second = createControllerBudgetProbe();
    await expect(
      first.search(0, { routeSessionId: second.voiceSessionId }),
    ).rejects.toMatchObject({
      code: "VOICE_SESSION_NOT_OWNER",
    });
    await expect(
      second.search(0, { trustedSessionId: first.voiceSessionId }),
    ).rejects.toThrow(/^voice_session_mismatch$/);
    for (const probe of [first, second]) {
      expect(probe.observe()).toMatchObject({
        requests: 0,
        searches: 0,
        posts: 0,
        withTransaction: 0,
      });
    }
  });

  it("keeps all candidates and blocks SearchDestinations with an explicit call budget", async ({
    task,
  }) => {
    const { observation, results } = await runControllerBudgetProbe(
      "explicit-budget-control",
    );
    Object.assign(task.meta, { observation });
    expectCandidates(results);
    expect(observation).toMatchObject({
      requests: 4,
      searches: 4,
      posts: 0,
      withTransaction: 4,
      limit: 3,
    });
  });

  it.for(["sequential", "parallel", "reconnect"] as const)(
    "binds the gateway-verified call to a budget and blocks SearchDestinations on every %s controller search",
    async (mode, { task }) => {
      const { observation, results } = await runControllerBudgetProbe(mode);
      Object.assign(task.meta, { observation });
      expectCandidates(results);
      // handleResolveLocation now wraps every resolve_location call in
      // withGeoCallScope bound to a VoiceGeoCallBudget built from the
      // gateway-verified session; without a real sessionRepository/PG, each
      // call attempts exactly one reservation and is denied, so geocoding
      // still succeeds but SearchDestinations is never posted.
      expect(observation).toMatchObject({
        requests: 4,
        searches: 4,
        posts: 0,
        withTransaction: 4,
        limit: 3,
      });
    },
  );
});
