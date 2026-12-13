import { describe, expect, it } from "vitest";
import { voiceAgentToolCallSchema } from "@drts/contracts";
import { VoiceDomainToolPorts } from "../../../apps/api/src/modules/voice-booking/voice-domain-tool-ports";

describe("VA-B11 cross-product change", () => {
  it("does not offer an in-place edit or unlinked cancellation for six wheelchair passengers", async () => {
    const events: unknown[] = [];
    const repository = {
      findSessionById: async () => ({ callId: "call", leaseEpoch: 1 }),
      findResourceScopeById: async () => ({ scopeId: "scope", version: 7 }),
      createOrGetTaskIntent: async () => ({ intentId: "intent" }),
      createProposal: async (proposal: unknown) => proposal,
      appendApplicationEvent: async (event: unknown) => {
        events.push(event);
        return event;
      },
      listApplicationEvents: async () => events,
    };
    const ports = new VoiceDomainToolPorts(
      {} as never,
      undefined,
      undefined,
      { repository } as never,
      undefined,
      undefined,
      {
        ownedMobility: {
          getOrderForRead: async () => ({
            orderId: "original",
            status: "created",
            aggregateVersion: 3,
            serviceProductCode: "taxi_realtime",
            runtimeProfileCode: "ordinary_taxi",
          }),
        },
      } as never,
    );
    const run = (name: string, args: object) =>
      ports.executeToolCall(voiceAgentToolCallSchema.parse({ name, args }), {
        claims: {
          voiceSessionId: "session",
          resourceScopeId: "scope",
          leaseEpoch: 1,
        } as never,
        trustedContext: { executionRef: name, leaseEpoch: 1 } as never,
        authorizedOrderIds: ["original"],
        signal: new AbortController().signal,
      });
    const change = await run("prepare_booking_change", {
      booking_ref: "original",
      changes: { passenger_count: 6, required_capabilities: ["wheelchair"] },
    });
    const cancel = await run("prepare_booking_cancellation", {
      booking_ref: "original",
    });
    expect.soft(change.data.effect).toBeUndefined();
    expect.soft(change.data.rebook_ref).toEqual(expect.any(String));
    expect(cancel.error_code).toBe("CAPABILITY_UNAVAILABLE");
  });
});
