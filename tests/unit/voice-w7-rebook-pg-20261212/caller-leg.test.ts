import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { createRebookLeg } from "../../integration/voice-customer-service/w7-rebook/caller-leg";

it("binds consecutive native caller answers to different playback tickets on one leg", async () => {
  const sid = randomUUID();
  const armed: string[] = [];
  const leg = createRebookLeg(
    sid,
    async () => ({
      leaseEpoch: 1,
      inputEpoch: 0,
      resourceScopeId: "scope",
      routeProfileVersion: 1,
      sessionVersion: 1,
    }),
    async (id) => {
      armed.push(id);
      return true;
    },
  );
  try {
    const listen = async (effect: string) =>
      leg.listen({
        tool: "present_confirmation",
        outcome: "ok",
        correlation_ref: randomUUID(),
        data: {
          proposal_ref: randomUUID(),
          confirmation_id: randomUUID(),
          authoritative_readback: effect,
        },
      });
    const first = await listen("請確認取消原單");
    const second = await listen("請確認重訂");
    expect(armed).toEqual([
      first.confirmationUtterance.confirmationId,
      second.confirmationUtterance.confirmationId,
    ]);
    expect(first.sourceUtteranceRefs).toEqual([`utt_${sid}_1`]);
    expect(second.sourceUtteranceRefs).toEqual([`utt_${sid}_2`]);
    for (const key of [
      "confirmationId",
      "providerCallId",
      "providerResponseId",
      "providerItemId",
      "requestId",
    ] as const)
      expect(first.confirmationUtterance[key]).not.toEqual(
        second.confirmationUtterance[key],
      );
  } finally {
    leg.close();
  }
});
