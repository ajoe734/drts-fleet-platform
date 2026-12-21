import { voiceToolExecutionResultSchema } from "@drts/contracts";
import { describe, expect, it } from "vitest";
import { fixture } from "../voice-w7-rebook-preflight-20261212/fixture";

// preview(undefined) calls the ordinary prepare_booking tool, without a rebook task.
async function prepareBooking() {
  const h = fixture();
  const prepared = await h.preview(undefined);
  expect(prepared.outcome).toBe("ok");
  const ref = String(prepared.data.proposal_ref);
  const proposal = h.proposals.get(ref)!;
  expect(proposal.status).toBe("prepared");
  expect(h.slots.size).toBe(0);
  return { h, ref, proposal };
}

describe("respond_to_confirmation before system readback", () => {
  it.each(["confirm", "reject", "correct", "unclear"])(
    "rejects %s and explains how to present the same proposal",
    async (decision) => {
      const { h, ref } = await prepareBooking();
      const result = voiceToolExecutionResultSchema.parse(
        await h.run(
          "respond_to_confirmation",
          { proposal_ref: ref, decision },
          [],
        ),
      );
      expect(result).toMatchObject({
        outcome: "rejected",
        error_code: "CONFIRMATION_NOT_ARMED",
        data: {},
        error_message:
          "The system has not played the official summary for this confirmation. If the caller wants to proceed, call present_confirmation with the same proposal_ref. Do not read the summary yourself, search for locations again, or prepare a new proposal.",
      });
    },
  );
});
