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
      ...h.speech(sourceUtteranceRefs[0]!),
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
    expect(
      (await gatewayConfirm(h, oldRef, ["utt_call-session_2"])).data.status,
    ).toBe("cancelled");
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

  it.each(["cancel", "create"])(
    "only accepts one fresh answer for %s, then replays its receipt",
    async (step) => {
      const h = fixture();
      const { oldRef, newRef } = await h.pair();
      h.session.inputEpoch = 0;
      const first = await h.arm(oldRef);
      const prior = "utt_call-session_2";
      if (step === "create") {
        expect((await gatewayConfirm(h, oldRef, [prior])).data.status).toBe(
          "cancelled",
        );
        await h.arm(newRef);
      }
      const ref = step === "create" ? newRef : oldRef;
      const source = step === "create" ? "utt_call-session_3" : prior;
      const proof = h.speech(source);
      const answer = proof.confirmationUtterance!;
      const previous = (first.evidence as typeof proof).confirmationUtterance;
      const invalid = [
        { confirmationUtterance: undefined },
        { inputEpoch: 1 },
        { sourceUtteranceRefs: [source, "item:late"] },
        { sourceUtteranceRefs: ["utt_call-session_9"] },
        { providerCallId: "other" },
        { providerResponseId: "other" },
        ...[
          { callerLegId: "other" },
          { confirmationId: "old" },
          { echoFiltered: false },
          { startedAfterPlaybackSeq: answer.startedAfterPlaybackSeq - 1 },
          { playbackGeneration: answer.playbackGeneration + 1 },
          ...(previous
            ? [
                { requestId: previous.requestId },
                { providerItemId: previous.providerItemId },
              ]
            : []),
        ].map((change) => ({
          confirmationUtterance: { ...answer, ...change },
        })),
      ];
      for (const extra of invalid) {
        expect(
          (await gatewayConfirm(h, ref, [source], { ...proof, ...extra }))
            .outcome,
        ).toBe("rejected");
      }
      for (const alias of [
        "item:late_for_2",
        "utt_call-session_1",
        ...(previous ? [prior] : []),
      ]) {
        expect((await gatewayConfirm(h, ref, [alias])).outcome).toBe(
          "rejected",
        );
      }
      const write = step === "create" ? h.create : h.cancel;
      expect(write).not.toHaveBeenCalled();
      expect((await gatewayConfirm(h, ref, [source])).outcome).toBe("ok");
      expect((await gatewayConfirm(h, ref, [])).data.idempotent_replay).toBe(
        true,
      );
      expect(write).toHaveBeenCalledOnce();
    },
  );

  it.each([
    { required_capabilities: ["wheelchair"] },
    { luggage_size: "oversized" },
    { luggage_size: "oversized", required_capabilities: ["wheelchair"] },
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
    expect.soft(change.data.proposal_ref).toBeUndefined();
    const cancel = await h.cancellation();
    if (cancel.data.proposal_ref) {
      const ref = String(cancel.data.proposal_ref);
      await h.arm(ref);
      await h.confirm(ref);
    }
    expect.soft(cancel.data.effect).toBeUndefined();
    expect(h.order.status).toBe("created");
  });

  it.each([
    { luggage_size: "oversized" },
    { timing: { mode: "on_demand" } },
    { dropoff_location_ref: "other" },
  ])(
    "invalidates an armed cancellation on correction without task_ref %j",
    async (changes) => {
      const h = fixture();
      const { oldRef } = await h.pair();
      await h.arm(oldRef);
      await h.run("prepare_booking_change", {
        booking_ref: "original",
        changes,
      });
      expect.soft((await h.confirm(oldRef)).outcome).toBe("rejected");
      expect(h.cancel).not.toHaveBeenCalled();
    },
  );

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

  it.each(["cancel", "create"])(
    "does not substitute a different booking grant at %s confirmation",
    async (step) => {
      const h = fixture();
      const { oldRef, newRef } = await h.pair();
      await h.arm(oldRef);
      if (step === "create") {
        expect((await h.confirm(oldRef)).data.status).toBe("cancelled");
        await h.arm(newRef);
      }
      h.access.grantRef = "replacement-grant";
      const result =
        step === "cancel"
          ? await h.confirm(oldRef)
          : await h.confirm(newRef, "yes-create");
      expect(result.outcome).toBe("rejected");
      expect(h.cancel).toHaveBeenCalledTimes(step === "create" ? 1 : 0);
      expect(h.create).not.toHaveBeenCalled();
    },
  );

  it.each(["grant_bound_operation", "backfill_call_session", "change receipt"])(
    "does not treat a historical %s as permission to rebook after revocation",
    async (source) => {
      const h = fixture();
      const { oldRef, newRef } = await h.pair();
      await h.arm(oldRef);
      expect((await h.confirm(oldRef)).data.status).toBe("cancelled");
      await h.arm(newRef);
      h.access.active = false;
      if (source === "change receipt") {
        const intent = h.intents.get(h.proposals.get(oldRef)!.intentId)!;
        h.intents.set("prior", {
          ...intent,
          action: "change_booking",
          intentId: "prior",
          operationRef: "prior-change",
        });
        h.access.receipt = {
          intentId: "prior",
          brandId: h.scope.brandId,
          callId: h.session.callId,
          action: "change_booking",
          status: "succeeded",
          orderId: "original",
        };
      } else {
        Object.assign(
          h.access.links.find((l) => l.resourceRef === "original")!,
          {
            ownershipSource: source,
            intentId: "prior",
          },
        );
      }
      // Keep the gateway snapshot authorized to exercise the transaction check.
      expect((await h.confirm(newRef, "yes-create")).outcome).toBe("rejected");
      expect(h.create).not.toHaveBeenCalled();
    },
  );

  it.each(["link", "receipt", "foreign link", "foreign receipt"])(
    "rechecks independent order access via %s",
    async (via) => {
      const h = fixture();
      const { oldRef, newRef } = await h.pair();
      await h.arm(oldRef);
      h.access.active = false;
      const callId = via.startsWith("foreign") ? "other" : h.session.callId;
      if (via.endsWith("link")) {
        h.access.links.push({
          voiceSessionId: h.session.voiceSessionId,
          callId,
          intentId: null,
          resourceType: "order",
          resourceRef: "original",
        });
      } else {
        const intent = h.intents.get(h.proposals.get(newRef)!.intentId)!;
        h.intents.set("prior", {
          ...intent,
          intentId: "prior",
          boundOrderId: "original",
          operationRef: "before",
          status: "committed",
        });
        h.access.receipt = {
          intentId: "prior",
          brandId: h.scope.brandId,
          callId,
          action: intent.action,
          status: "succeeded",
          orderId: "original",
        };
      }
      const cancelled = await gatewayConfirm(h, oldRef, ["utt_call-session_2"]);
      if (via.startsWith("foreign")) {
        expect(cancelled.outcome).toBe("rejected");
        expect(h.cancel).not.toHaveBeenCalled();
        return;
      }
      expect(cancelled.data.status).toBe("cancelled");
      await h.arm(newRef);
      const created = await gatewayConfirm(h, newRef, ["utt_call-session_3"]);
      expect(created.data.receipt_status).toBe("succeeded");
    },
  );

  it("rejects a missing playback watermark even when the input epoch is zero", async () => {
    const h = fixture();
    const { oldRef } = await h.pair();
    h.session.inputEpoch = 0;
    const slot = await h.arm(oldRef);
    delete (slot.evidence as Record<string, unknown>).armedAtInputEpoch;
    expect(
      (await gatewayConfirm(h, oldRef, ["utt_call-session_2"])).outcome,
    ).toBe("rejected");
    expect(h.cancel).not.toHaveBeenCalled();
  });

  it("uses the same pickup time for the list and the booking", async () => {
    const h = fixture();
    const list = await h.run("list_bookings", {});
    expect(list.data.bookings).toContainEqual(
      expect.objectContaining({
        booking_ref: "original",
        timing_mode: "scheduled",
        requested_at: h.order.reservationWindowStart,
      }),
    );
    const get = await h.run("get_booking", { booking_ref: "original" });
    expect(get.data.requested_at).toBe(h.order.reservationWindowStart);
  });

  it("does not recreate a trip whose conditions drifted after cancellation", async () => {
    const h = fixture();
    const { oldRef, newRef } = await h.pair();
    await h.arm(oldRef);
    expect((await h.confirm(oldRef)).data.status).toBe("cancelled");
    await h.arm(newRef);
    h.order.luggageCount++;
    expect((await h.confirm(newRef, "yes-create")).outcome).toBe("rejected");
    expect(h.create).not.toHaveBeenCalled();
  });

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

describe("authoritative original trip", () => {
  it.each(["unchanged", "explicit changes"])(
    "preserves a scheduled trip and luggage unless changed (%s)",
    async (mode) => {
      const h = fixture();
      h.offerReservation();
      h.order.luggageCount = 3;
      const keep = mode === "unchanged";
      const changes = keep
        ? {}
        : { timing: { mode: "on_demand" }, luggage_count: 1 };
      const change = await h.change(changes);
      const replacement = await h.preview(
        change.data.task_ref,
        keep
          ? {
              timing: {
                mode: "scheduled",
                pickup_at: h.order.reservationWindowStart,
                time_zone: "Asia/Taipei",
              },
              product_preference: "taxi_reservation",
              luggage_count: 3,
            }
          : changes,
      );
      expect(replacement.outcome).toBe("ok");
      const removal = await h.cancellation(change.data.task_ref);
      const oldRef = String(removal.data.proposal_ref);
      const newRef = String(replacement.data.proposal_ref);
      for (const ref of [oldRef, newRef]) {
        const summary = h.proposals.get(ref)!.authoritativeReadback;
        expect(summary).toContain(
          keep ? h.order.reservationWindowStart : "即時叫車",
        );
        expect(summary).toContain(keep ? "行李 3 件" : "行李 1 件");
      }
      await h.arm(oldRef);
      expect((await h.confirm(oldRef)).data.status).toBe("cancelled");
      await h.arm(newRef);
      expect((await h.confirm(newRef, "yes-create")).data.receipt_status).toBe(
        "succeeded",
      );
      expect(h.create.mock.calls[0]![0]).toMatchObject({
        reservationWindowStart: keep ? h.order.reservationWindowStart : null,
        luggageCount: keep ? 3 : 1,
        bookingRequirements: { passengerCount: 3, luggageCount: keep ? 3 : 1 },
      });
    },
  );

  it.each([
    "missing time",
    "unknown count",
    "wrong time",
    "wrong count",
    "pickup",
    "dropoff",
    "passenger",
    "instructions",
  ])(
    "blocks a mismatched or unverifiable %s before cancellation",
    async (mode) => {
      const h = fixture();
      h.offerReservation();
      h.order.luggageCount = 3;
      const timing = {
        mode: "scheduled",
        pickup_at: h.order.reservationWindowStart,
        time_zone: "Asia/Taipei",
      };
      if (mode === "missing time")
        Object.assign(h.order, { reservationWindowStart: null });
      if (mode === "unknown count")
        Object.assign(h.order, { luggageCount: null });
      if (mode === "wrong time")
        timing.pickup_at = new Date(Date.now() + 3_600_000).toISOString();
      if (mode === "pickup") h.pickup.address.lat += 0.001;
      if (mode === "dropoff") h.dropoff.address.address = "不同門";
      if (mode === "instructions")
        Object.assign(h.order, { notes: "請在側門接人" });
      const change = await h.run("prepare_booking_change", {
        booking_ref: "original",
        changes:
          mode === "passenger" ? { luggage_count: 3 } : { passenger_count: 3 },
      });
      expect(change.data.requires_rebooking).toBe(true);
      const task = change.data.task_ref;
      const preview = await h.preview(task, {
        timing,
        product_preference: "taxi_reservation",
        luggage_count: mode === "wrong count" ? 0 : 3,
      });
      expect(preview.outcome).not.toBe("ok");
      expect((await h.cancellation(task)).outcome).not.toBe("ok");
      expect(h.cancel).not.toHaveBeenCalled();
    },
  );

  it.each([
    { luggageCount: 3 },
    { reservationWindowStart: null },
    { pickup: { address: "丙" } },
  ])("checks original trip under the order lock %j", async (change) => {
    const h = fixture();
    const { oldRef } = await h.pair();
    await h.arm(oldRef);
    h.locked.override = change;
    expect((await h.confirm(oldRef)).outcome).toBe("rejected");
    expect(h.order.status).toBe("created");
  });
});
