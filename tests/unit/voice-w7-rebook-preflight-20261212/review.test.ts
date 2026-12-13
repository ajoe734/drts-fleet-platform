import { describe, expect, it } from "vitest";
import { VoiceToolGatewayService } from "../../../apps/api/src/modules/voice-booking/voice-tool-gateway.service";
import { VoiceBookingAuthorizationService } from "../../../apps/api/src/modules/voice-booking/voice-booking-authorization.service";
import { fixture } from "./fixture";

type Harness = ReturnType<typeof fixture>;

function gatewayConfirm(
  h: Harness,
  ref: string,
  sourceUtteranceRefs: string[],
  extra = {},
) {
  const {
    voiceSessionId,
    resourceScopeId,
    routeProfileVersion,
    leaseEpoch,
    sessionVersion,
    inputEpoch,
  } = h.session;
  const claims = {
    voiceSessionId,
    resourceScopeId,
    routeProfileVersion,
    leaseEpoch,
    scopes: ["session_execute"],
  };
  const gateway = new VoiceToolGatewayService(
    { authenticate: async () => claims } as never,
    h.repo,
    new VoiceBookingAuthorizationService(h.repo),
    h.ports,
    {
      headers: {},
      deadline: Date.now() + 5000,
      signal: new AbortController().signal,
    },
  );
  return gateway.executeToolCall({
    toolCall: {
      name: "respond_to_confirmation",
      args: { proposal_ref: ref, decision: "confirm" },
    },
    trustedContext: {
      voiceSessionId,
      resourceScopeId,
      routeProfileVersion,
      leaseEpoch,
      sessionVersion,
      inputEpoch,
      controlOwner: "ai",
      providerConnectionGeneration: 4,
      providerResponseId: "response_" + ref,
      providerCallId: "call_" + ref,
      executionRef: "execute_" + ref,
      sourceUtteranceRefs,
      lastProcessedInputSequence: 12,
      ...extra,
    },
  });
}

describe("Codex review of 8ddf5b137", () => {
  it("refuses an old answer with a late item alias after the second playback", async () => {
    const h = fixture();
    const { oldRef, newRef } = await h.pair();
    await h.arm(oldRef);
    h.session.inputEpoch = 2;
    const sources = ["request", "utt_call-session_2"];
    expect((await gatewayConfirm(h, oldRef, sources)).data.status).toBe(
      "cancelled",
    );
    const second = await h.arm(newRef, sources);
    second.playback_generation = 4;
    second.input_epoch = 2;
    const result = await gatewayConfirm(h, newRef, [
      ...sources,
      "item:late_for_2",
    ]);
    expect.soft(result.outcome).toBe("rejected");
    expect(h.create).not.toHaveBeenCalled();
  });

  it.each([
    { required_capabilities: ["wheelchair"] },
    { luggage_size: "oversized" },
  ])("requires preflight without task_ref for %j", async (changes) => {
    const h = fixture();
    Object.assign(h.order, {
      serviceBucket: "standard_taxi",
      runtimeProfileCode: "ordinary_taxi",
      serviceProductCode: "taxi_realtime",
    });
    const change = await h.run("prepare_booking_change", {
      booking_ref: "original",
      changes,
    });
    expect.soft(change.data.requires_rebooking).toBe(true);
    expect.soft(change.data.effect).toBeUndefined();
    const cancel = await h.cancellation();
    if (cancel.data.proposal_ref) {
      const ref = String(cancel.data.proposal_ref);
      await h.arm(ref);
      await h.confirm(ref);
    }
    expect.soft(cancel.data.effect).toBeUndefined();
    expect(h.order.status).toBe("created");
  });

  it("invalidates an armed cancellation on correction without task_ref", async () => {
    const h = fixture();
    const { oldRef } = await h.pair();
    await h.arm(oldRef);
    await h.run("prepare_booking_change", {
      booking_ref: "original",
      changes: { luggage_size: "oversized" },
    });
    expect.soft((await h.confirm(oldRef)).outcome).toBe("rejected");
    expect(h.cancel).not.toHaveBeenCalled();
  });

  it.each(["before gateway", "at cancellation", "at creation", "never"])(
    "checks grant revocation %s",
    async (when) => {
      const h = fixture();
      const { oldRef, newRef } = await h.pair();
      await h.arm(oldRef);
      if (when === "before gateway") h.access.active = false;
      if (when === "at cancellation") h.access.revokeAtTransaction = true;
      h.access.reads.length = 0;
      const result = await gatewayConfirm(h, oldRef, ["utt_call-session_2"]);
      if (when === "before gateway" || when === "at cancellation") {
        if (when === "at cancellation")
          expect.soft(h.access.reads).toContain(true);
        expect.soft(result.outcome).toBe("rejected");
        expect(h.cancel).not.toHaveBeenCalled();
        return;
      }
      expect(result.data.status).toBe("cancelled");
      await h.arm(newRef);
      if (when === "at creation") h.access.revokeAtTransaction = true;
      h.access.reads.length = 0;
      const created = await gatewayConfirm(h, newRef, ["utt_call-session_3"]);
      if (when === "at creation") {
        expect.soft(h.access.reads).toContain(true);
        expect.soft(created.outcome).toBe("rejected");
        expect(h.create).not.toHaveBeenCalled();
      } else {
        expect(created.data.receipt_status).toBe("succeeded");
        expect(h.create).toHaveBeenCalledOnce();
      }
    },
  );

  it("does not turn a reserved trip with luggage into an immediate empty taxi", async () => {
    const h = fixture();
    h.order.luggageCount = 3;
    const original = await h.run("get_booking", { booking_ref: "original" });
    expect
      .soft(original.data.requested_at)
      .toBe(h.order.reservationWindowStart);
    expect.soft(original.data.luggage_count).toBe(3);
    const change = await h.change({ passenger_count: 3 });
    const preview = await h.preview(change.data.task_ref);
    expect.soft(preview.outcome).not.toBe("ok");
    const removal = await h.cancellation(change.data.task_ref);
    if (removal.data.proposal_ref) {
      const ref = String(removal.data.proposal_ref);
      await h.arm(ref);
      await h.confirm(ref);
    }
    expect(h.order.status).toBe("created");
  });
});
