import type { OwnedOrderRecord } from "@drts/contracts";
import { VoiceMediaOutputFence } from "../../../apps/voice-media-worker/src/media/output-fence";
import {
  createNativeConfirmationReadbackPlayer,
  createNativeToolCallExecutor,
} from "../../../apps/voice-media-worker/src/server/native-confirmation-wiring";
import { describe, expect, it, vi } from "vitest";
import { VoiceToolGatewayService } from "../../../apps/api/src/modules/voice-booking/voice-tool-gateway.service";
import {
  VoiceBookingAuthorizationService,
  isOrderWithinVoiceScope,
  resolveOrderOwnershipRoleForPhone,
} from "../../../apps/api/src/modules/voice-booking/voice-booking-authorization.service";
import type { OwnedMobilityRepository } from "../../../apps/api/src/modules/owned-mobility/owned-mobility.repository";
import { OwnedMobilityService } from "../../../apps/api/src/modules/owned-mobility/owned-mobility.service";
import {
  applyVoiceBookingQualification,
  verifiedRebookPassengerHash,
} from "../../../apps/api/src/modules/owned-mobility/voice-booking-qualification";
import { VehicleEligibilityRepository } from "../../../apps/api/src/modules/vehicle-eligibility/vehicle-eligibility.repository";
import { bookingRequirementFailures } from "../../../apps/api/src/modules/vehicle-eligibility/booking-requirements";
import { fixture } from "./fixture";

type Harness = ReturnType<typeof fixture>;

function gateway(h: Harness) {
  const { voiceSessionId, resourceScopeId, routeProfileVersion, leaseEpoch } =
    h.session;
  const claims = {
    voiceSessionId,
    resourceScopeId,
    routeProfileVersion,
    leaseEpoch,
    scopes: ["session_execute", "order_read_bound"],
  };
  return new VoiceToolGatewayService(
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
}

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
  return gateway(h).executeToolCall({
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
    h.setLuggage(3);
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
      h.setLuggage(3);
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
      h.setLuggage(3);
      const timing = {
        mode: "scheduled",
        pickup_at: h.order.reservationWindowStart,
        time_zone: "Asia/Taipei",
      };
      if (mode === "missing time")
        Object.assign(h.order, { reservationWindowStart: null });
      if (mode === "unknown count")
        Object.assign(h.order, {
          luggageCount: null,
          bookingRequirements: undefined,
        });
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

// The two counters come from different parts of the real worker. Only HTTP,
// audio transmission, provider evidence and storage are replaced here.
async function nativePair(h: Harness, providerConnectionGeneration: number) {
  const { oldRef, newRef } = await h.pair();
  const sessionId = h.session.voiceSessionId;
  const fence = new VoiceMediaOutputFence({
    sessionId,
    scopeId: h.scope.scopeId,
    maxBufferedAudioMs: 1000,
    sink: { clear() {}, write() {} },
  });
  const api: Parameters<
    typeof createNativeConfirmationReadbackPlayer
  >[0]["voiceApiClient"] = {
    getSession: async () => ({ session: h.session }) as never,
    issueCapability: async () => ({ token: "fixture" }) as never,
    executeToolCall: async (_sid, _token, request) =>
      gateway(h).executeToolCall(request),
    markConfirmationReadbackCompleted: async (
      voiceSessionId,
      _token,
      confirmationId,
      meta,
    ) => ({
      confirmationId,
      ...meta,
      armed: await h.confirmation.markProposalReadbackCompleted({
        voiceSessionId,
        confirmationId,
        ...meta,
      }),
    }),
  };
  const execute = createNativeToolCallExecutor(api);
  const play = createNativeConfirmationReadbackPlayer({
    voiceApiClient: api,
    playAudio: async () => true,
  });
  const signal = new AbortController().signal;
  for (const [index, ref] of [oldRef, newRef].entries()) {
    const playbackSequence = index + 1;
    const prior = "utt_call-session_" + playbackSequence;
    const presented = await execute(
      sessionId,
      { name: "present_confirmation", args: { proposal_ref: ref } },
      "present_" + ref,
      signal,
      {
        sourceUtteranceRefs: [prior],
        providerConnectionGeneration,
        playbackSequence,
        playbackGeneration: fence.getGeneration(),
      },
    );
    fence.localClear();
    const meta = {
      playbackSequence,
      playbackGeneration: fence.getGeneration(),
    };
    expect(meta.playbackGeneration).toBe(2 * playbackSequence);
    expect(await play(sessionId, presented, signal, meta)).toBe(true);
    fence.localClear();
    h.session.inputEpoch++;
    const source = "utt_call-session_" + h.session.inputEpoch;
    const proof = h.speech(source).confirmationUtterance!;
    const result = await execute(
      sessionId,
      {
        name: "respond_to_confirmation",
        args: { proposal_ref: ref, decision: "confirm" },
      },
      proof.providerCallId,
      signal,
      {
        ...meta,
        sourceUtteranceRefs: [source],
        providerConnectionGeneration,
        confirmationUtterance: proof,
        confirmationTranscript: async () => "對",
        isConfirmationCurrent: (lease) => lease === h.session.leaseEpoch,
        isConnectionCurrent: () => true,
        confirmationSignal: signal,
      },
    );
    expect(result.data.receipt_status, result.error_code).toBe("succeeded");
  }
  expect(h.cancel).toHaveBeenCalledOnce();
  expect(h.create).toHaveBeenCalledOnce();
}

async function confirmPair(h: Harness, oldRef: string, newRef: string) {
  await h.arm(oldRef);
  expect(
    (await gatewayConfirm(h, oldRef, ["utt_call-session_2"])).data.status,
  ).toBe("cancelled");
  await h.arm(newRef);
  expect(
    (await gatewayConfirm(h, newRef, ["utt_call-session_3"])).data
      .receipt_status,
  ).toBe("succeeded");
  expect(h.create).toHaveBeenCalledOnce();
  return h.create.mock.calls[0]![0];
}

async function lostPhone(h: Harness) {
  const { oldRef, newRef } = await h.pair();
  await h.arm(oldRef);
  expect(
    (await gatewayConfirm(h, oldRef, ["utt_call-session_2"])).data.status,
  ).toBe("cancelled");
  await h.arm(newRef);
  const source = "utt_call-session_3";
  const proof = h.speech(source);
  const send = () => gatewayConfirm(h, newRef, [source], proof);
  const phone = h.caller.phone;
  h.caller.phone = "";
  const cancellation = h.proposals.get(oldRef)!.operationRef;
  const creation = h.proposals.get(newRef)!.operationRef;
  const receipt = (ref: string) =>
    h.repo.findOperationReceiptByExecutionRef(h.session.voiceSessionId, ref);
  const status = async (ref: string) =>
    (await h.run("get_operation_status", { operation_ref: ref })).data.status;
  return { send, phone, cancellation, creation, receipt, status };
}

describe("Codex review of 5995e5d9d", () => {
  it.each([1, 2, 4])(
    "confirms two readbacks over connection %i",
    async (generation) => {
      await nativePair(fixture(), generation);
    },
  );

  it.each([2, 4, 8])(
    "checks the actual matrix for %i pieces of luggage",
    async (count) => {
      const h = fixture();
      h.setLuggage(count);
      const change = await h.change({ timing: { mode: "on_demand" } });
      const preview = await h.preview(change.data.task_ref, {
        luggage_count: count,
      });
      const removal = await h.cancellation(change.data.task_ref);
      if (removal.data.proposal_ref) {
        const created = await confirmPair(
          h,
          String(removal.data.proposal_ref),
          String(preview.data.proposal_ref),
        );
        expect(created.bookingRequirements?.luggageCount).toBe(count);
      }
      if (count === 2) {
        expect(preview.outcome).toBe("ok");
        expect(h.create).toHaveBeenCalledOnce();
      } else {
        expect.soft(preview.outcome).not.toBe("ok");
        expect.soft(removal.data.proposal_ref).toBeUndefined();
        expect.soft(h.order.status).toBe("created");
        expect(h.cancel).not.toHaveBeenCalled();
      }
    },
  );

  it.each(["other phone", "booker", "passenger only", "same phone"])(
    "keeps the authorized order contacts for %s",
    async (mode) => {
      const h = fixture();
      const passenger = h.order.passenger;
      if (mode === "same phone") h.caller.phone = passenger.phone;
      if (mode === "booker")
        h.order.bookingRequirements!.bookerContact = {
          name: "代訂人",
          phone: h.caller.phone,
        };
      if (mode === "passenger only") h.order.bookingRequirements = undefined;
      const order = h.order as unknown as OwnedOrderRecord;
      expect(
        isOrderWithinVoiceScope(order, {
          resourceScopeId: h.scope.scopeId,
          brandId: h.scope.brandId,
        }),
      ).toBe(true);
      expect(
        resolveOrderOwnershipRoleForPhone(
          order,
          mode === "booker" ? h.caller.phone : passenger.phone,
        ),
      ).toBe(mode === "booker" ? "booker" : "passenger");
      const request = await h.change({ timing: { mode: "on_demand" } });
      const preview = await h.preview(request.data.task_ref);
      const removal = await h.cancellation(request.data.task_ref);
      if (mode === "passenger only") {
        expect(preview.outcome).toBe("unavailable");
        expect(removal.data.proposal_ref).toBeUndefined();
        expect(h.order.status).toBe("created");
        return;
      }
      const created = await confirmPair(
        h,
        String(removal.data.proposal_ref),
        String(preview.data.proposal_ref),
      );
      expect(created.passenger.phone).toBe(passenger.phone);
      expect(created.bookingRequirements).toMatchObject({
        passengerContact: { phone: passenger.phone },
        bookerContact: {
          phone: mode === "booker" ? h.caller.phone : passenger.phone,
        },
        driverContactRole: "passenger",
      });
    },
  );

  it.each([true, false])(
    "reads both receipts after caller loss (bind fault %s)",
    async (fault) => {
      const h = fixture();
      const { send, phone, cancellation, creation, receipt, status } =
        await lostPhone(h);
      const bind = h.repo.bindIntentResource.bind(h.repo);
      const spy = vi
        .spyOn(h.repo, "bindIntentResource")
        .mockImplementation(async (input, tx) => {
          if (fault && input.status === "failed")
            throw new Error("binding unavailable");
          return bind(input, tx);
        });
      const result = await send();
      spy.mockRestore();
      const oldReceipt = await receipt(cancellation);
      const newReceipt = await receipt(creation);
      const statuses = [await status(cancellation), await status(creation)];
      expect(oldReceipt?.state).toBe("succeeded");
      expect(result.data).toMatchObject({
        operation_ref: creation,
        cancellation_operation_ref: cancellation,
      });
      expect(h.create).not.toHaveBeenCalled();
      h.caller.phone = phone;
      const replay = await send();
      if (result.data.receipt_status === "failed") {
        expect.soft(replay.outcome).not.toBe("ok");
        expect.soft(h.create).not.toHaveBeenCalled();
      }
      if (fault) {
        expect(newReceipt).toBeNull();
        expect(statuses).toEqual(["succeeded", "drafting"]);
        expect(result.error_code).toBe("OPERATION_PENDING");
        expect(result.data.receipt_status).toBe("unknown");
        expect(result.outcome).toBe("pending");
        expect(replay.data.receipt_status).toBe("succeeded");
        expect(h.commands).toHaveLength(1);
      } else {
        expect(result.data.receipt_status).toBe("failed");
        expect(newReceipt?.state).toBe("failed");
        expect(statuses).toEqual(["succeeded", "failed"]);
        expect(await status(creation)).toBe("failed");
        expect(
          h.events.filter((e) => e.eventType === "create_booking_failed"),
        ).toHaveLength(1);
      }
    },
  );
});

describe("independent readback and connection evidence", () => {
  it.each(["cancel", "create"])(
    "rejects unknown transport and expired %s answers",
    async (step) => {
      const h = fixture();
      const { oldRef, newRef } = await h.pair();
      await h.arm(oldRef);
      if (step === "create") {
        expect(
          (
            await gatewayConfirm(h, oldRef, ["utt_call-session_2"], {
              providerConnectionGeneration: 1,
            })
          ).data.status,
        ).toBe("cancelled");
        await h.arm(newRef, undefined, 4);
      }
      const ref = step === "cancel" ? oldRef : newRef;
      const sources = [
        step === "cancel" ? "utt_call-session_2" : "utt_call-session_3",
      ];
      expect(
        (
          await gatewayConfirm(h, ref, sources, {
            providerConnectionGeneration: 0,
          })
        ).outcome,
      ).toBe("rejected");
      vi.useFakeTimers();
      try {
        vi.setSystemTime(Date.parse(h.proposals.get(ref)!.expiresAt) + 1);
        expect(
          (
            await gatewayConfirm(h, ref, sources, {
              providerConnectionGeneration: 1,
            })
          ).error_code,
        ).toBe("PROPOSAL_EXPIRED");
      } finally {
        vi.useRealTimers();
      }
      expect(step === "cancel" ? h.cancel : h.create).not.toHaveBeenCalled();
    },
  );
});

describe("replacement capacity", () => {
  it("refuses to infer capacity without the matrix service", async () => {
    const h = fixture({ withMatrix: false });
    const request = await h.change({ timing: { mode: "on_demand" } });
    expect((await h.preview(request.data.task_ref)).outcome).toBe(
      "unavailable",
    );
    expect(
      (await h.cancellation(request.data.task_ref)).data.proposal_ref,
    ).toBeUndefined();
  });

  it.each([
    "inactive",
    "expired",
    "future",
    "seats",
    "conditional",
    "product",
    "meter",
  ])("rechecks %s capability after cancellation playback", async (mode) => {
    const h = fixture();
    const { oldRef } = await h.pair();
    await h.arm(oldRef);
    h.updateMatrix((item) => {
      if (mode === "inactive") item.active = false;
      if (mode === "expired")
        item.effectiveUntil = new Date(Date.now() - 1000).toISOString();
      if (mode === "future")
        item.effectiveFrom = new Date(Date.now() + 3600000).toISOString();
      if (mode === "seats") item.seatCount = 2;
      if (mode === "conditional") item.conditionallyAllowed = true;
      if (mode === "product") item.supportedProducts = [];
      if (mode === "meter") item.taxiMeterRequired = false;
    });
    expect(
      (await gatewayConfirm(h, oldRef, ["utt_call-session_2"])).outcome,
    ).toBe("rejected");
    expect(h.order.status).toBe("created");
    expect(h.cancel).not.toHaveBeenCalled();
  });

  it("honors configured extra capacity, then checks it again at creation", async () => {
    const h = fixture();
    h.setLuggage(4);
    h.updateMatrix((item) => {
      if (item.licenseType === "taxi") item.luggageCapacity = 4;
    });
    const request = await h.change({ timing: { mode: "on_demand" } });
    const preview = await h.preview(request.data.task_ref, {
      luggage_count: 4,
    });
    const removal = await h.cancellation(request.data.task_ref);
    const oldRef = String(removal.data.proposal_ref);
    const newRef = String(preview.data.proposal_ref);
    await h.arm(oldRef);
    expect((await h.confirm(oldRef)).data.status).toBe("cancelled");
    await h.arm(newRef);
    h.updateMatrix((item) => {
      item.luggageCapacity = 2;
    });
    expect(
      (await gatewayConfirm(h, newRef, ["utt_call-session_3"])).data
        .receipt_status,
    ).toBe("failed");
    expect(h.create).not.toHaveBeenCalled();
  });
});

describe("replacement contact integrity", () => {
  it("keeps the driver contact role without disclosing phone numbers on either proposal", async () => {
    const h = fixture();
    const req = h.order.bookingRequirements!;
    req.driverContactRole = "booker";
    req.bookerContact = { name: "代訂人", phone: "0922222222" };
    const { oldRef, newRef } = await h.pair();
    const created = await confirmPair(h, oldRef, newRef);
    expect(created.passenger).toEqual(h.order.passenger);
    expect(created.bookingRequirements).toMatchObject({
      driverContactRole: "booker",
      bookerContact: req.bookerContact,
      passengerContact: req.passengerContact,
    });
    for (const p of h.proposals.values()) {
      expect(p.authoritativeReadback).toContain("聯絡代訂人");
      for (const phone of [
        req.bookerContact.phone,
        req.passengerContact.phone,
        h.caller.phone,
      ]) {
        expect(JSON.stringify(p)).not.toContain(phone);
        expect(JSON.stringify(h.events)).not.toContain(phone);
      }
    }
  });

  it.each(["passenger", "booker", "role", "caller"])(
    "preserves the original on %s drift at cancellation",
    async (change) => {
      const h = fixture();
      const { oldRef } = await h.pair();
      await h.arm(oldRef);
      const req = structuredClone(h.order.bookingRequirements!);
      if (change === "caller") h.caller.phone = "0900000001";
      else if (change === "passenger")
        h.locked.override = {
          passenger: { ...h.order.passenger, phone: "0988888888" },
        };
      else {
        if (change === "booker") req.bookerContact.phone = "0988888888";
        if (change === "role") req.driverContactRole = "booker";
        h.locked.override = { bookingRequirements: req };
      }
      expect(
        (await gatewayConfirm(h, oldRef, ["utt_call-session_2"])).outcome,
      ).toBe("rejected");
      expect(h.order.status).toBe("created");
      expect(h.create).not.toHaveBeenCalled();
    },
  );

  it.each([
    "conflict",
    "missing role",
    "missing passenger",
    "missing booker",
    "no snapshot",
  ])("requires verifiable original contacts (%s)", async (mode) => {
    const h = fixture();
    if (mode === "conflict") h.order.passenger.phone = "0988888888";
    if (mode === "missing role")
      Reflect.deleteProperty(h.order.bookingRequirements!, "driverContactRole");
    if (mode === "missing passenger")
      Reflect.deleteProperty(h.order, "passenger");
    if (mode === "missing booker")
      h.order.bookingRequirements!.bookerContact.phone = " ";
    if (mode === "no snapshot") h.order.bookingRequirements = undefined;
    const change = await h.change({ timing: { mode: "on_demand" } });
    const preview = await h.preview(change.data.task_ref);
    expect(preview.outcome).toBe("unavailable");
    expect(preview.error_message).toContain("人工");
    expect(
      (await h.cancellation(change.data.task_ref)).data.proposal_ref,
    ).toBeUndefined();
    expect(h.order.status).toBe("created");
  });

  it.each(["caller", "passenger", "role"])(
    "stops a new booking on %s drift after cancellation",
    async (mode) => {
      const h = fixture();
      const { oldRef, newRef } = await h.pair();
      await h.arm(oldRef);
      expect((await h.confirm(oldRef)).data.status).toBe("cancelled");
      await h.arm(newRef);
      if (mode === "caller") h.caller.phone = "0900000001";
      if (mode === "passenger") h.order.passenger.phone = "0988888888";
      if (mode === "role")
        h.order.bookingRequirements!.driverContactRole = "booker";
      expect(
        (await gatewayConfirm(h, newRef, ["utt_call-session_3"])).data
          .receipt_status,
      ).toBe("failed");
      expect(h.create).not.toHaveBeenCalled();
    },
  );
});

describe("reconciliation of cancelled and replacement operations", () => {
  it.each(["event failure", "binding not applied"])(
    "returns both operations without a terminal claim on %s",
    async (fault) => {
      const h = fixture();
      const { send, phone, cancellation, creation, receipt, status } =
        await lostPhone(h);
      if (fault === "event failure") {
        const append = h.repo.appendApplicationEvent.bind(h.repo);
        vi.spyOn(h.repo, "appendApplicationEvent").mockImplementation(
          async (event, tx) => {
            if (event.eventType === "create_booking_failed")
              throw new Error("event storage unavailable");
            return append(event, tx);
          },
        );
      } else {
        vi.spyOn(h.repo, "bindIntentResource").mockResolvedValueOnce(undefined);
      }
      const result = await send();
      expect.soft(result).toMatchObject({
        outcome: "pending",
        error_code: "OPERATION_PENDING",
        data: {
          operation_ref: creation,
          cancellation_operation_ref: cancellation,
          receipt_status: "unknown",
        },
        suggested_next_actions: ["get_operation_status"],
      });
      expect(await status(cancellation)).toBe("succeeded");
      expect.soft(await status(creation)).toBe("drafting");
      expect(await receipt(cancellation)).toMatchObject({
        resourceRef: "original",
        state: "succeeded",
      });
      expect.soft(await receipt(creation)).toBeNull();
      expect
        .soft(h.events.filter((e) => e.eventType === "create_booking_failed"))
        .toHaveLength(0);
      expect(h.create).not.toHaveBeenCalled();
      h.caller.phone = phone;
      expect((await send()).data.receipt_status).toBe("succeeded");
      expect(h.commands).toHaveLength(1);
    },
  );

  it("never replaces a prior durable create receipt with failure", async () => {
    const h = fixture();
    const { send, creation, status } = await lostPhone(h);
    const intent = await h.repo.findIntentByOperationRef(
      h.session.voiceSessionId,
      creation,
    );
    h.commands.push([
      "existing",
      intent!.intentId,
      "brand",
      "call",
      "hash",
      "already-created",
    ]);
    const result = await send();
    expect.soft(result.data.receipt_status).not.toBe("failed");
    expect(await status(creation)).toBe("succeeded");
    expect(h.intents.get(intent!.intentId)!.status).not.toBe("failed");
    expect(
      h.events.filter((e) => e.eventType === "create_booking_failed"),
    ).toHaveLength(0);
    expect(h.create).not.toHaveBeenCalled();
  });

  it("keeps a real command receipt exception retryable with the same confirmation", async () => {
    const h = fixture();
    const { send, phone, cancellation, creation, receipt, status } =
      await lostPhone(h);
    h.caller.phone = phone;
    h.faults.createReceipt = true;
    await expect(send()).rejects.toThrow("receipt write failed");
    expect(await status(cancellation)).toBe("succeeded");
    expect(await status(creation)).toBe("drafting");
    expect(await receipt(creation)).toBeNull();
    expect(h.commands).toHaveLength(0);
    expect(h.enqueue).not.toHaveBeenCalled();
    h.faults.createReceipt = false;
    expect((await send()).data.receipt_status).toBe("succeeded");
    expect((await send()).data.idempotent_replay).toBe(true);
    expect(await status(creation)).toBe("succeeded");
    expect(h.commands).toHaveLength(1);
    expect(h.cancel).toHaveBeenCalledOnce();
  });
});

it.each([
  { brandId: "another-brand" },
  { resourceScopeId: "another-scope" },
  { tenantId: "another-tenant" },
])(
  "does not carry contacts from a foreign order %j even with an old grant",
  async (fields) => {
    const h = fixture();
    Object.assign(h.order, fields);
    const change = await h.change({ timing: { mode: "on_demand" } });
    const preview = await h.preview(change.data.task_ref);
    expect(preview.outcome).toBe("rejected");
    expect(
      (await h.cancellation(change.data.task_ref)).data.proposal_ref,
    ).toBeUndefined();
    expect(h.order.status).toBe("created");
  },
);

// Exercise ORDERCORE through the actual qualification/CAS boundary. Only
// persistence, the transaction and post-commit projections are local doubles.
function attachOrderWriter(h: Harness) {
  type WriteOrder = (
    client: unknown,
    order: OwnedOrderRecord,
  ) => Promise<number>;
  const insertVoiceOrder = vi.fn<WriteOrder>().mockResolvedValue(1);
  const updateOrderWithCas = vi
    .fn<WriteOrder>()
    .mockResolvedValue(h.order.aggregateVersion + 1);
  const service: OwnedMobilityService = Object.assign(
    Object.create(OwnedMobilityService.prototype),
    {
      ownedMobilityRepository: {
        isEnabled: () => true,
        withTransaction: async (
          work: (client: unknown) => Promise<unknown>,
          tx: unknown,
        ) => work(tx),
        findOrderForUpdate: async () => ({
          order: h.order,
          aggregateVersion: h.order.aggregateVersion,
        }),
        updateOrderWithCas,
        insertVoiceOrder,
      },
      applyAuthoritativeOrder: () => undefined,
      listComplianceGatesForOrder: () => [],
      resolveDispatchQueueState: () => ({}),
    },
  );
  Object.assign(h.ownedMobility, {
    commitVoiceOrderMutation: service.commitVoiceOrderMutation.bind(service),
    createVoiceOrder: service.createVoiceOrder.bind(service),
  });
  return { updateOrderWithCas, insertVoiceOrder };
}

async function ordinaryTaxi() {
  const seed = fixture();
  const { oldRef, newRef } = await seed.pair();
  const created = await confirmPair(seed, oldRef, newRef);
  const h = fixture();
  Object.assign(h.order, created, {
    orderId: "original",
    cancellationFeeMinor: 75,
    cancelableUntil: new Date(Date.now() + 600000).toISOString(),
  });
  return h;
}

describe("Codex review of 1a34d986c", () => {
  describe.each(["edit", "cancel"])("ordinary %s", (action) => {
    it.each([2, 4, 8])("checks %i bags without task_ref", async (count) => {
      const h = await ordinaryTaxi();
      const { updateOrderWithCas } = attachOrderWriter(h);
      const edit = await h.run("prepare_booking_change", {
        booking_ref: "original",
        changes: { luggage_count: count },
      });
      const target = action === "cancel" ? await h.cancellation() : edit;
      if (target.data.proposal_ref) {
        const ref = String(target.data.proposal_ref);
        await h.arm(ref);
        expect(
          (await gatewayConfirm(h, ref, ["utt_call-session_2"])).data
            .receipt_status,
        ).toBe("succeeded");
      }
      if (count === 2) {
        expect(edit.data.effect).toBe("change_booking");
        if (action === "cancel") expect(h.order.status).toBe("cancelled");
        else expect(updateOrderWithCas.mock.calls[0]?.[1].luggageCount).toBe(2);
      } else {
        expect
          .soft(
            updateOrderWithCas.mock.calls.map((call) => call[1].luggageCount),
          )
          .toEqual([]);
        expect.soft(h.order.status).toBe("created");
        expect.soft(target.data.proposal_ref).toBeUndefined();
        expect(edit.data.requires_rebooking).toBe(true);
      }
    });
  });

  it("accepts extra configured luggage space only when the same license fits the existing passengers", async () => {
    for (const seats of [2, 3]) {
      const h = await ordinaryTaxi();
      const { updateOrderWithCas } = attachOrderWriter(h);
      h.updateMatrix((item) => {
        if (item.licenseType === "taxi") {
          item.luggageCapacity = 4;
          item.seatCount = seats;
        }
      });
      const edit = await h.run("prepare_booking_change", {
        booking_ref: "original",
        changes: { luggage_count: 4 },
      });
      if (seats === 2) {
        expect(edit.data.requires_rebooking).toBe(true);
        expect((await h.cancellation()).data.proposal_ref).toBeUndefined();
      } else {
        const ref = String(edit.data.proposal_ref);
        await h.arm(ref);
        expect(
          (await gatewayConfirm(h, ref, ["utt_call-session_2"])).data
            .receipt_status,
        ).toBe("succeeded");
        expect(
          updateOrderWithCas.mock.calls[0]?.[1].bookingRequirements,
        ).toMatchObject({ passengerCount: 3, luggageCount: 4 });
      }
    }
  });

  it("rechecks ordinary edit capacity after playback", async () => {
    const h = await ordinaryTaxi();
    const { updateOrderWithCas } = attachOrderWriter(h);
    const edit = await h.run("prepare_booking_change", {
      booking_ref: "original",
      changes: { luggage_count: 3 },
    });
    const ref = String(edit.data.proposal_ref);
    await h.arm(ref);
    h.updateMatrix((item) => {
      item.luggageCapacity = 2;
    });
    const answer = await gatewayConfirm(h, ref, ["utt_call-session_2"]);
    expect.soft(updateOrderWithCas).not.toHaveBeenCalled();
    expect(answer.error_code).toBe("CAPABILITY_UNAVAILABLE");
  });

  it.each([true, false])(
    "preserves the passenger at insertVoiceOrder (with ID %s)",
    async (identified) => {
      const h = fixture();
      if (identified)
        Object.assign(h.order.passenger, {
          passengerId: "passenger-p",
          roles: ["passenger"],
        });
      const { insertVoiceOrder } = attachOrderWriter(h);
      const { oldRef, newRef } = await h.pair();
      await h.arm(oldRef);
      expect(
        (await gatewayConfirm(h, oldRef, ["utt_call-session_2"])).data.status,
      ).toBe("cancelled");
      await h.arm(newRef);
      const result = await gatewayConfirm(h, newRef, ["utt_call-session_3"]);
      const inserted = insertVoiceOrder.mock.calls[0]![1];
      expect.soft(inserted.passenger).toEqual(h.order.passenger);
      expect(verifiedRebookPassengerHash in inserted).toBe(false);
      expect(result.data.receipt_status).toBe("succeeded");
    },
  );

  it("rejects changed contact details at the final qualification mapping", async () => {
    const h = fixture();
    Object.assign(h.order.passenger, {
      passengerId: "passenger-p",
      roles: ["passenger"],
    });
    const { oldRef, newRef } = await h.pair();
    const order = await confirmPair(h, oldRef, newRef);
    const bookingRequirements = structuredClone(order.bookingRequirements!);
    bookingRequirements.passengerContact.phone = "0988888888";
    expect(() =>
      applyVoiceBookingQualification(order, {
        bookingRequirements,
        bookingQualification: order.bookingQualification!,
      }),
    ).toThrowError(
      expect.objectContaining({ code: "VOICE_PRODUCT_HANDOFF_REQUIRED" }),
    );
  });

  it.each(["name", "phone"] as const)(
    "does not cancel for an identified passenger with a different confirmed %s",
    async (field) => {
      const h = fixture();
      Object.assign(h.order.passenger, {
        passengerId: "passenger-p",
        roles: ["passenger"],
      });
      h.order.bookingRequirements!.passengerContact[field] =
        field === "name" ? "另一人" : "0988888888";
      const change = await h.change({ timing: { mode: "on_demand" } });
      expect((await h.preview(change.data.task_ref)).outcome).toBe(
        "unavailable",
      );
      expect(
        (await h.cancellation(change.data.task_ref)).data.proposal_ref,
      ).toBeUndefined();
      expect(h.cancel).not.toHaveBeenCalled();
      expect(h.create).not.toHaveBeenCalled();
    },
  );

  it.each(["different ID", "mutated role"])(
    "rejects a returned passenger with a %s and keeps independent receipts",
    async (mismatch) => {
      const h = fixture();
      Object.assign(h.order.passenger, {
        passengerId: "passenger-p",
        roles: ["passenger"],
      });
      const { oldRef, newRef } = await h.pair();
      await h.arm(oldRef);
      expect((await h.confirm(oldRef)).data.status).toBe("cancelled");
      h.create.mockImplementationOnce(async (order) => {
        if (mismatch === "different ID")
          return {
            ...order,
            passenger: { ...order.passenger, passengerId: "another" },
          };
        order.passenger.roles = ["employee"];
        return order;
      });
      await h.arm(newRef);
      const result = await gatewayConfirm(h, newRef, ["utt_call-session_3"]);
      expect(result.error_code).toBe("ORDER_VERSION_CHANGED");
      const cancellation = h.proposals.get(oldRef)!.operationRef;
      const creation = h.proposals.get(newRef)!.operationRef;
      expect(result.data).toMatchObject({
        cancellation_operation_ref: cancellation,
        operation_ref: creation,
        receipt_status: "failed",
      });
      const receipt = (ref: string) =>
        h.repo.findOperationReceiptByExecutionRef(
          h.session.voiceSessionId,
          ref,
        );
      expect(await receipt(cancellation)).toMatchObject({ state: "succeeded" });
      expect(await receipt(creation)).toMatchObject({ state: "failed" });
      expect(h.enqueue).not.toHaveBeenCalled();
    },
  );

  it("keeps ordinary creation contact-only even if a matching profile has an ID", async () => {
    const h = fixture();
    const { insertVoiceOrder } = attachOrderWriter(h);
    const preview = await h.preview(undefined);
    expect(preview.data.effect).toBe("create_booking");
    const ref = String(preview.data.proposal_ref);
    await h.arm(ref);
    expect((await gatewayConfirm(h, ref, ["utt_call-session_2"])).outcome).toBe(
      "ok",
    );
    const inserted = insertVoiceOrder.mock.calls[0]![1];
    const contact = { name: "Voice Caller", phone: h.caller.phone };
    expect(inserted.passenger).toEqual(contact);
    expect(
      applyVoiceBookingQualification(
        {
          ...inserted,
          passenger: {
            ...contact,
            passengerId: "unverified",
            roles: ["passenger"],
          },
        },
        {
          bookingRequirements: inserted.bookingRequirements!,
          bookingQualification: inserted.bookingQualification!,
        },
      ).passenger,
    ).toEqual(contact);
  });
});

async function persistedMatrix(h: Harness, bothRegistered: boolean) {
  const records = h.vehicleEligibility
    .listMatrix()
    .filter((item) => item.supportedProducts.includes("taxi_realtime"));
  const repository = new VehicleEligibilityRepository({
    isEnabled: () => true,
    query: async (_sql: string, params?: [string[]]) => ({
      rows: params
        ? [
            {
              configured: true,
              records: structuredClone(
                records.filter((item) => params[0].includes(item.licenseType)),
              ),
            },
          ]
        : records.map((record) => ({ record: structuredClone(record) })),
    }),
  } as never);
  Object.assign(h.vehicleEligibility, {
    repository,
    regulatoryRegistryService: {
      listVehicles: () =>
        records
          .filter((item) => bothRegistered || item.licenseType === "taxi")
          .map((item) => ({
            vehicleId: item.licenseType,
            supportedServiceBuckets: ["standard_taxi"],
          })),
      getVehicleLicenseType: (id: string) => id,
    },
  });
  h.domain.vehicleMatrix = repository;
  await h.vehicleEligibility.onModuleInit();
  return async () => {
    records.find(
      (item) => item.licenseType === "multi_purpose_taxi",
    )!.luggageCapacity = 2;
    expect(
      (await repository.loadAll()).map((row) =>
        bookingRequirementFailures(h.order.bookingRequirements!, row),
      ),
    ).toEqual([
      ["BOOKING_LUGGAGE_CAPACITY_EXCEEDED"],
      ["BOOKING_LUGGAGE_CAPACITY_EXCEEDED"],
    ]);
  };
}

describe("Codex review of 1a34d986c matrix and expiry", () => {
  it.each(["preview", "cancel", "create", "both registered", "unchanged"])(
    "uses the full stored matrix at %s",
    async (stage) => {
      const h = fixture();
      h.setLuggage(3);
      const reduce = await persistedMatrix(h, stage === "both registered");
      const change = await h.change({ timing: { mode: "on_demand" } });
      if (stage === "preview") await reduce();
      const preview = await h.preview(change.data.task_ref, {
        luggage_count: 3,
      });
      const cancel = await h.cancellation(change.data.task_ref);
      if (cancel.data.proposal_ref) {
        const ref = String(cancel.data.proposal_ref);
        await h.arm(ref);
        if (stage === "cancel" || stage === "both registered") await reduce();
        const result = await gatewayConfirm(h, ref, ["utt_call-session_2"]);
        if (result.data.status === "cancelled") {
          const newRef = String(preview.data.proposal_ref);
          await h.arm(newRef);
          if (stage === "create") await reduce();
          const created = await gatewayConfirm(h, newRef, [
            "utt_call-session_3",
          ]);
          if (stage === "create")
            expect.soft(created.data).toMatchObject({
              original_status: "cancelled",
              receipt_status: "failed",
              cancellation_operation_ref: cancel.data.operation_ref,
              operation_ref: preview.data.operation_ref,
            });
          if (stage === "unchanged")
            expect(created.data.receipt_status).toBe("succeeded");
        }
      }
      if (stage === "preview")
        expect.soft(preview.data.proposal_ref).toBeUndefined();
      expect
        .soft(h.order.status)
        .toBe(
          ["create", "unchanged"].includes(stage) ? "cancelled" : "created",
        );
      expect(h.create).toHaveBeenCalledTimes(stage === "unchanged" ? 1 : 0);
    },
  );

  it.each([2, 3])(
    "checks pickup revision with capacity %i",
    async (capacity) => {
      const h = fixture();
      h.offerReservation();
      h.setLuggage(3);
      const items = h.vehicleEligibility.listMatrix();
      const current = items.find(
        (row) => row.licenseType === "multi_purpose_taxi",
      )!;
      items.push({
        ...current,
        capabilityId: "pickup-revision",
        effectiveFrom: new Date(Date.now() + 3600000).toISOString(),
        luggageCapacity: capacity,
      });
      h.vehicleEligibility.updateMatrix(
        { items },
        { actorId: "operator", actorType: "platform_admin", tenantId: null },
      );
      const task = (await h.change()).data.task_ref;
      const preview = await h.preview(task, {
        timing: {
          mode: "scheduled",
          pickup_at: h.order.reservationWindowStart,
          time_zone: "Asia/Taipei",
        },
        product_preference: "taxi_reservation",
        luggage_count: 3,
      });
      const removal = await h.cancellation(task);
      if (removal.data.proposal_ref)
        await confirmPair(
          h,
          String(removal.data.proposal_ref),
          String(preview.data.proposal_ref),
        );
      expect
        .soft(h.order.status)
        .toBe(capacity === 3 ? "cancelled" : "created");
      expect.soft(h.create).toHaveBeenCalledTimes(capacity === 3 ? 1 : 0);
      expect(preview.outcome === "ok").toBe(capacity === 3);
    },
  );

  it.each(["revocation", "receipt drift", "rollback", "other slot"])(
    "protects expired replacement on %s",
    async (mode) => {
      vi.useFakeTimers({ toFake: ["Date"] });
      try {
        const h = fixture();
        const { oldRef, newRef } = await h.pair();
        await h.arm(oldRef);
        expect((await h.confirm(oldRef)).data.status).toBe("cancelled");
        const proposal = h.proposals.get(newRef)!;
        const active = await h.arm(newRef);
        if (mode === "other slot") {
          active.proposal_id = "another-proposal";
        }
        vi.advanceTimersByTime(121000);
        if (mode === "revocation") h.access.active = false;
        if (mode === "receipt drift")
          h.intents.get(h.proposals.get(oldRef)!.intentId)!.boundOrderId =
            "other";
        if (mode === "rollback") {
          vi.spyOn(h.repo, "appendApplicationEvent").mockRejectedValueOnce(
            new Error("write failure"),
          );
          await expect(h.present(newRef)).rejects.toThrow("write failure");
          expect(h.intents.get(proposal.intentId)?.status).toBe("drafting");
          expect(h.proposals.get(newRef)?.status).toBe("awaiting_confirmation");
          expect(h.session.activeConfirmationId).toBe(active.confirmation_id);
        }
        const result = await h.present(newRef);
        if (mode === "revocation" || mode === "receipt drift") {
          expect(result.data).toEqual({});
          expect(h.intents.get(proposal.intentId)?.status).toBe("drafting");
        } else {
          expect(result.data.submitted).toBe(false);
          expect(h.intents.get(proposal.intentId)?.status).toBe("abandoned");
          if (mode === "other slot")
            expect(h.session.activeConfirmationId).toBe(active.confirmation_id);
        }
        expect(h.create).not.toHaveBeenCalled();
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it.each(["present", "answer"])(
    "reconciles expiry after cancellation at %s",
    async (stage) => {
      vi.useFakeTimers({ toFake: ["Date"] });
      try {
        const h = fixture();
        const { oldRef, newRef } = await h.pair();
        const cancel = h.proposals.get(oldRef)!.operationRef;
        const create = h.proposals.get(newRef)!.operationRef;
        await h.arm(oldRef);
        expect(
          (await gatewayConfirm(h, oldRef, ["utt_call-session_2"])).data.status,
        ).toBe("cancelled");
        if (stage === "answer") await h.arm(newRef);
        vi.advanceTimersByTime(121000);
        const expired =
          stage === "answer"
            ? await gatewayConfirm(h, newRef, ["utt_call-session_3"])
            : await h.present(newRef);
        expect(expired.error_code).toBe("PROPOSAL_EXPIRED");
        const data = {
          original_status: "cancelled",
          cancellation_operation_ref: cancel,
          operation_ref: create,
          receipt_status: "rejected",
          submitted: false,
        };
        expect(h.session.activeConfirmationId).toBeNull();
        expect(h.proposals.get(newRef)?.status).toBe("expired");
        expect.soft(expired.data).toMatchObject(data);
        expect
          .soft(expired.suggested_next_actions)
          .toContain("request_handoff");
        expect
          .soft(
            (await h.run("get_operation_status", { operation_ref: create }))
              .data,
          )
          .toMatchObject({
            ...data,
            status: "rejected",
            error_code: "PROPOSAL_EXPIRED",
          });
        expect(
          (await h.run("get_operation_status", { operation_ref: cancel })).data
            .status,
        ).toBe("succeeded");
        expect((await h.confirm(newRef, "yes-create")).data).toMatchObject(
          data,
        );
        h.access.active = false;
        expect(
          (await h.run("get_operation_status", { operation_ref: create }))
            .error_code,
        ).toBe("RESOURCE_NOT_ACCESSIBLE");
        expect((await h.present(newRef)).data).toEqual({});
        expect(h.create).not.toHaveBeenCalled();
        expect(
          h.events.filter((e) => e.eventType === "create_booking_expired"),
        ).toHaveLength(1);
      } finally {
        vi.useRealTimers();
      }
    },
  );
});

describe("Codex review of 1a34d986c additional boundaries", () => {
  it.each([
    "employee",
    "cardholder",
    "vip",
    "tenant",
    "partner",
    "program",
    "blank ID",
  ])(
    "stops before cancellation for non-transferable passenger %s",
    async (scope) => {
      const h = fixture();
      Object.assign(h.order.passenger, {
        passengerId: scope === "blank ID" ? "  " : "passenger-p",
        roles: [
          "passenger",
          ...(["employee", "cardholder", "vip"].includes(scope) ? [scope] : []),
        ],
      });
      if (scope === "tenant") {
        Object.assign(h.order, { tenantId: "tenant" });
        Object.assign(h.scope.runtimeMapping, { tenantId: "tenant" });
      }
      if (scope === "partner") Object.assign(h.order, { partnerId: "partner" });
      if (scope === "program")
        Object.assign(h.order, { partnerProgramId: "program" });
      const change = await h.change({ timing: { mode: "on_demand" } });
      const preview = await h.preview(change.data.task_ref);
      expect.soft(preview.outcome).toBe("unavailable");
      expect.soft(preview.error_message).toContain("人工");
      expect(
        (await h.cancellation(change.data.task_ref)).data.proposal_ref,
      ).toBeUndefined();
      expect(h.order.status).toBe("created");
    },
  );

  it("rechecks partner scope on the locked original", async () => {
    const h = fixture();
    const { oldRef } = await h.pair();
    await h.arm(oldRef);
    h.locked.override = { partnerId: "partner" };
    expect(
      (await gatewayConfirm(h, oldRef, ["utt_call-session_2"])).outcome,
    ).toBe("rejected");
    expect(h.order.status).toBe("created");
  });

  it.each(["missing", "read error", "empty", "deleted class"])(
    "never fills gaps from the vehicle cache on %s",
    async (reason) => {
      const h = fixture();
      h.setLuggage(3);
      const change = await h.change({ timing: { mode: "on_demand" } });
      if (reason === "missing") delete h.domain.vehicleMatrix;
      else
        h.domain.vehicleMatrix = {
          loadAll: async () => {
            if (reason === "read error") throw new Error("storage unavailable");
            return reason === "empty"
              ? []
              : h.vehicleEligibility
                  .listMatrix()
                  .filter((row) => row.licenseType === "taxi");
          },
        };
      expect(
        (await h.preview(change.data.task_ref, { luggage_count: 3 })).outcome,
      ).toBe("unavailable");
      expect(
        (await h.cancellation(change.data.task_ref)).data.proposal_ref,
      ).toBeUndefined();
      expect(h.order.status).toBe("created");
    },
  );
});

// Use the real cancellation path, including its synchronous precondition,
// CAS and release. Only durable storage and after-commit sinks are doubles.
function cancellationWriter(
  h: Harness,
  onLock = async () => {},
  assignmentBundle = {},
) {
  const updateOrderWithCas = vi.fn(
    async (_tx: unknown, order: OwnedOrderRecord) => {
      Object.assign(h.order, order);
      return ++h.order.aggregateVersion;
    },
  );
  const repository = {
    isEnabled: () => true,
    withTransaction: async (
      work: (client: unknown) => Promise<unknown>,
      tx: unknown,
    ) => work(tx),
    findOrderForUpdate: h.domain.ownedMobilityRepository.findOrderForUpdate,
    loadOrderCancellationForUpdate: vi.fn(async () => {
      await onLock();
      return {
        order: structuredClone(h.order),
        aggregateVersion: h.order.aggregateVersion,
        assignment: null,
        task: null,
        dispatchJobs: [],
        assignmentVersion: 1,
        ...assignmentBundle,
      };
    }),
    updateOrderWithCas,
    persistOrderWorkflow: vi
      .fn<(tx: unknown, workflow: unknown) => Promise<void>>()
      .mockResolvedValue(undefined),
    releaseDispatchResourceReservations: vi.fn(async () => {}),
    updateActiveDispatchBooking: vi.fn<
      OwnedMobilityRepository["updateActiveDispatchBooking"]
    >(async () => {}),
  };
  const service: OwnedMobilityService = Object.assign(
    Object.create(OwnedMobilityService.prototype),
    {
      ownedMobilityRepository: repository,
      orders: [h.order],
      listComplianceGatesForOrder: () => [],
      resolveDispatchQueueState: () => ({}),
    },
  );
  Object.assign(h.domain, { ownedMobilityRepository: repository });
  Object.assign(h.ownedMobility, {
    cancelOwnedOrder: async (
      ...args: Parameters<typeof service.cancelOwnedOrder>
    ) => {
      const result = await service.cancelOwnedOrder(...args);
      return { ...result, finalize: async () => {} };
    },
  });
  return repository;
}

describe("Codex review of 10829b270", () => {
  it.each(["omit", "preserve", "clear", "no task"])(
    "retains wheelchair after a timing correction (%s)",
    async (mode) => {
      const h = fixture();
      const first = await h.change({
        passenger_count: 1,
        required_capabilities: ["wheelchair"],
      });
      const task = first.data.task_ref;
      const second = await h.run("prepare_booking_change", {
        booking_ref: "original",
        ...(mode === "no task" ? {} : { task_ref: task }),
        changes: {
          timing: { mode: "on_demand" },
          ...(mode === "clear" ? { required_capabilities: [] } : {}),
        },
      });
      expect(second.data.task_ref).toBe(task);
      const preview = await h.preview(task, {
        passenger_count: 1,
        ...(mode === "preserve"
          ? { required_capabilities: ["wheelchair"] }
          : {}),
      });
      const cancel = await h.cancellation(task);
      if (cancel.data.proposal_ref)
        await confirmPair(
          h,
          String(cancel.data.proposal_ref),
          String(preview.data.proposal_ref),
        );
      expect.soft(preview.outcome === "ok").toBe(mode === "clear");
      expect
        .soft(h.order.status)
        .toBe(mode === "clear" ? "cancelled" : "created");
      expect(h.create).toHaveBeenCalledTimes(mode === "clear" ? 1 : 0);
    },
  );

  it("keeps explicit stops, instructions and luggage across changes without storing free text", async () => {
    const h = fixture();
    const changes = {
      pickup_location_ref: "pickup",
      passenger_instructions: "請留意乘客行李",
      luggage_count: 2,
    };
    const task = (await h.change(changes)).data.task_ref;
    const timing = { mode: "on_demand" };
    await h.run("prepare_booking_change", {
      booking_ref: "original",
      task_ref: task,
      changes: { timing },
    });
    expect(JSON.stringify(h.events)).not.toContain(
      changes.passenger_instructions,
    );
    h.pickup.address.address = "新上車點";
    expect((await h.preview(task, { timing })).outcome).not.toBe("ok");
    expect((await h.preview(task, { timing, ...changes })).outcome).toBe("ok");
  });

  it("requires a new verified request if the prior field evidence is incomplete", async () => {
    const h = fixture();
    const { oldRef } = await h.pair();
    await h.arm(oldRef);
    const request = h.events.find(
      (e) => e.eventType === "booking_replacement_requested",
    )!;
    Reflect.deleteProperty(request.publicProjection, "field_hashes");
    const task = request.taskRef;
    await h.run("prepare_booking_change", {
      booking_ref: "original",
      task_ref: task,
      changes: { timing: { mode: "on_demand" } },
    });
    expect((await h.preview(task)).outcome).not.toBe("ok");
    expect((await h.confirm(oldRef)).outcome).toBe("rejected");
    expect(h.cancel).not.toHaveBeenCalled();
  });

  it.each(["during lock", "before answer", "unchanged"])(
    "rechecks the persisted matrix %s",
    async (phase) => {
      const h = fixture();
      Object.assign(h.order, {
        approvalRequestIds: [],
        complianceFlags: [],
        bookedBy: null,
        onsiteContact: null,
      });
      h.setLuggage(3);
      const reduce = await persistedMatrix(h, true);
      const writer = cancellationWriter(h, async () => {
        if (phase === "during lock") await reduce();
      });
      const task = (await h.change({ timing: { mode: "on_demand" } })).data
        .task_ref;
      const preview = await h.preview(task, { luggage_count: 3 });
      const ref = String((await h.cancellation(task)).data.proposal_ref);
      if (phase === "unchanged") {
        await confirmPair(h, ref, String(preview.data.proposal_ref));
        expect(writer.updateOrderWithCas).toHaveBeenCalledOnce();
        expect(h.matrixReads).toEqual(["share", "read", "share", "read"]);
        return;
      }
      await h.arm(ref);
      if (phase === "before answer") await reduce();
      const result = await gatewayConfirm(h, ref, ["utt_call-session_2"]);
      if (phase === "during lock")
        expect(writer.loadOrderCancellationForUpdate).toHaveBeenCalled();
      expect(h.matrixReads).toEqual(["share", "read"]);
      expect.soft(writer.updateOrderWithCas).not.toHaveBeenCalled();
      expect.soft(result.data.status).not.toBe("cancelled");
      expect(h.order.status).toBe("created");
    },
  );

  describe.each(["pickup", "dropoff"] as const)("%s directions", (key) => {
    it.each([
      "different",
      "explicit",
      "same",
      "different place",
      "new entrance",
      "new meeting point",
    ])("compares driver instructions (%s)", async (mode) => {
      const h = fixture();
      const normalizedAddress = h.order[key].address;
      const address = normalizedAddress + "（乘客描述：東門）";
      Object.assign(h.order[key], { normalizedAddress, placeId: key, address });
      Object.assign(h[key].address, { ...h.order[key] });
      if (mode === "different" || mode === "explicit")
        h[key].address.address = address.replace("東", "西");
      if (mode === "different place")
        Object.assign(h[key].address, { placeId: "elsewhere" });
      if (mode === "new entrance")
        Object.assign(h[key], { entranceId: "west" });
      if (mode === "new meeting point")
        Object.assign(h[key], { pickupPlan: { pickupPointRef: "west" } });
      const task = (
        await h.change({
          timing: { mode: "on_demand" },
          ...(mode === "explicit" ? { [key + "_location_ref"]: key } : {}),
        })
      ).data.task_ref;
      const preview = await h.preview(task);
      const cancel = await h.cancellation(task);
      if (cancel.data.proposal_ref) {
        const created = await confirmPair(
          h,
          String(cancel.data.proposal_ref),
          String(preview.data.proposal_ref),
        );
        expect(created[key].address).toBe(h[key].address.address);
      }
      const allowed = mode === "explicit" || mode === "same";
      expect.soft(preview.outcome === "ok").toBe(allowed);
      expect(h.order.status).toBe(allowed ? "cancelled" : "created");
    });
  });

  it.each(["correct", "reject", "rollback", "revoked", "reused answer"])(
    "tracks the unsubmitted operation after cancellation (%s)",
    async (mode) => {
      vi.useFakeTimers({ toFake: ["Date"] });
      try {
        const h = fixture();
        const { oldRef, newRef } = await h.pair();
        const cancel = h.proposals.get(oldRef)!.operationRef;
        const create = h.proposals.get(newRef)!.operationRef;
        await h.arm(oldRef);
        expect(
          (await gatewayConfirm(h, oldRef, ["utt_call-session_2"])).data.status,
        ).toBe("cancelled");
        await h.arm(newRef);
        const answer = () =>
          h.run(
            "respond_to_confirmation",
            {
              proposal_ref: newRef,
              decision: mode === "reject" ? "reject" : "correct",
            },
            [
              mode === "reused answer"
                ? "utt_call-session_2"
                : "utt_call-session_3",
            ],
          );
        if (mode === "rollback") {
          vi.spyOn(h.repo, "appendApplicationEvent").mockRejectedValueOnce(
            new Error("rollback correction"),
          );
          await expect(answer()).rejects.toThrow("rollback correction");
          expect(h.proposals.get(newRef)?.status).toBe("awaiting_confirmation");
          expect(h.intents.get(h.proposals.get(newRef)!.intentId)?.status).toBe(
            "drafting",
          );
        }
        if (mode === "revoked") h.access.active = false;
        const result = await answer();
        if (mode === "revoked" || mode === "reused answer") {
          expect(result.outcome).toBe("rejected");
          expect(h.intents.get(h.proposals.get(newRef)!.intentId)?.status).toBe(
            "drafting",
          );
          return;
        }
        const data = {
          original_status: "cancelled",
          cancellation_operation_ref: cancel,
          operation_ref: create,
          receipt_status: "rejected",
          submitted: false,
        };
        expect.soft(result.data).toMatchObject({
          ...data,
          decision_status: mode === "reject" ? "rejected" : "corrected",
        });
        expect.soft(result.suggested_next_actions).toContain("request_handoff");
        const status = (operation_ref: string) =>
          h.run("get_operation_status", { operation_ref });
        expect
          .soft((await status(create)).data)
          .toMatchObject({ ...data, status: "rejected" });
        expect((await status(cancel)).data.status).toBe("succeeded");
        expect(
          (
            await h.preview(h.proposals.get(newRef)!.taskRef, {
              passenger_count: 2,
            })
          ).outcome,
        ).not.toBe("ok");
        expect((await h.confirm(newRef, "yes-create")).outcome).toBe(
          "rejected",
        );
        vi.advanceTimersByTime(121000);
        expect.soft((await h.present(newRef)).data).toMatchObject(data);
        expect
          .soft((await status(create)).data)
          .toMatchObject({ ...data, status: "rejected" });
        expect(
          h.events.filter(
            (e) =>
              e.operationRef === create &&
              e.publicProjection.receipt_status === "rejected",
          ),
        ).toHaveLength(1);
        h.access.active = false;
        expect((await status(create)).error_code).toBe(
          "RESOURCE_NOT_ACCESSIBLE",
        );
        expect(h.cancel).toHaveBeenCalledOnce();
        expect(h.create).not.toHaveBeenCalled();
      } finally {
        vi.useRealTimers();
      }
    },
  );
});

// Start with a real same-call creation and the domain's actual dispatch
// projection. No grant, scope, contact, product or order ID is added to it.
async function dispatchedVoiceTaxi(assigned = true) {
  const h = fixture();
  Object.assign(h.vehicleEligibility, {
    regulatoryRegistryService: { getVehicleLicenseType: (id: string) => id },
  });
  h.access.active = false;
  h.offerReservation();
  h.updateMatrix((row) => {
    if (row.licenseType === "multi_purpose_taxi") {
      row.supportedProducts = row.supportedProducts.filter(
        (code) => code !== "taxi_realtime",
      );
    }
  });
  const { insertVoiceOrder } = attachOrderWriter(h);
  const first = await h.preview(undefined, {
    passenger_count: 1,
    luggage_count: 1,
  });
  const ref = String(first.data.proposal_ref);
  await h.arm(ref);
  const created = await gatewayConfirm(h, ref, ["utt_call-session_2"]);
  expect(created.data.receipt_status).toBe("succeeded");
  const original = insertVoiceOrder.mock.calls[0]![1];
  expect(original).toMatchObject({
    orderId: created.data.booking_ref,
    tenantId: null,
    serviceProductCode: "taxi_realtime",
    bookingRequirements: { passengerCount: 1, luggageCount: 1 },
  });
  const authorization = new VoiceBookingAuthorizationService(h.repo);
  const authorized = await authorization.listAuthorizedOrderIds(
    h.session.voiceSessionId,
    h.scope.scopeId,
  );
  expect(authorized).toEqual([original.orderId]);
  h.authorized.splice(0, h.authorized.length, ...authorized);
  const dispatch: OwnedMobilityService = Object.assign(
    Object.create(OwnedMobilityService.prototype),
    {
      forwarderSourceMap: new Map(),
      dispatchAttempts: [],
      listComplianceGatesForOrder: () => [],
      resolveDispatchQueueState: () => ({}),
    },
  );
  const bundle = await dispatch["buildDispatchAssignmentBundle"](
    {
      dispatchJobId: "job",
      orderId: original.orderId,
      mode: "auto",
      status: "matching",
      latestEtaMinutes: null,
      createdAt: original.createdAt,
      updatedAt: original.updatedAt,
    },
    original,
    "taxi",
    "driver",
  );
  expect(bundle.task.bookingRequirements).toEqual(original.bookingRequirements);
  for (const key of Object.keys(h.order)) Reflect.deleteProperty(h.order, key);
  Object.assign(h.order, assigned ? bundle.order : original);
  const timing = {
    mode: "scheduled",
    pickup_at: new Date(Date.now() + 7200000).toISOString(),
    time_zone: "Asia/Taipei",
  };
  const preview = (task: unknown, luggage_count = 3) =>
    h.preview(task, {
      timing,
      passenger_count: 1,
      luggage_count,
      product_preference: "taxi_reservation",
    });
  return { h, original, bundle, insertVoiceOrder, timing, preview };
}

describe("10829b270 same-call source", () => {
  it.each([
    "replace",
    "lost assignment",
    "changed assignment",
    "original now fits",
    "target reduced",
    "without hint",
  ])("checks the assigned vehicle and both products (%s)", async (mode) => {
    const { h, original, bundle, insertVoiceOrder, timing, preview } =
      await dispatchedVoiceTaxi();
    const assigned = {
      assignment: bundle.assignment,
      task: bundle.task,
      dispatchJobs: [bundle.dispatchJob],
    };
    const writer = cancellationWriter(h, async () => {}, assigned);
    const booking_ref = original.orderId;
    const current = await h.run("get_booking", { booking_ref });
    expect(current.outcome).toBe("ok");
    const change = await h.run("prepare_booking_change", {
      booking_ref,
      ...(mode === "without hint"
        ? {}
        : { task_ref: current.data.replacement_task_ref }),
      changes: { timing, luggage_count: 3 },
    });
    expect(change.data.requires_rebooking).toBe(true);
    const task = change.data.task_ref;
    const replacement = await preview(task);
    expect(replacement.outcome).toBe("ok");
    const cancel = await h.cancellation(task, booking_ref);
    expect(cancel.outcome).toBe("ok");
    expect(cancel.data.operation_ref).not.toBe(replacement.data.operation_ref);
    const oldRef = String(cancel.data.proposal_ref);
    const newRef = String(replacement.data.proposal_ref);
    expect(h.proposals.get(oldRef)!.authoritativeReadback).toContain(
      "行李 3 件",
    );
    expect(h.proposals.get(oldRef)!.authoritativeReadback).toContain(
      "解除原派車",
    );
    await h.arm(oldRef, ["utt_call-session_2"]);
    if (mode === "lost assignment")
      Object.assign(assigned, { assignment: null, task: null });
    if (mode === "changed assignment") {
      assigned.assignment.assignmentId = "different";
      assigned.task.assignmentId = "different";
    }
    if (mode === "original now fits" || mode === "target reduced") {
      h.updateMatrix((row) => {
        if (mode === "original now fits" && row.licenseType === "taxi")
          row.luggageCapacity = 3;
        if (
          mode === "target reduced" &&
          row.licenseType === "multi_purpose_taxi"
        )
          row.luggageCapacity = 2;
      });
    }
    const cancelled = await gatewayConfirm(h, oldRef, ["utt_call-session_3"]);
    if (mode !== "replace" && mode !== "without hint") {
      expect(cancelled.outcome).toBe("rejected");
      expect(writer.updateOrderWithCas).not.toHaveBeenCalled();
      expect(h.order.status).toBe("assigned");
      expect(writer.releaseDispatchResourceReservations).not.toHaveBeenCalled();
      return;
    }
    expect(cancelled.data.status).toBe("cancelled");
    expect(writer.persistOrderWorkflow.mock.calls[0]?.[1]).toMatchObject({
      driverTasks: [{ taskId: bundle.task.taskId, status: "cancelled" }],
      dispatchAssignments: [
        { assignmentId: bundle.assignment.assignmentId, status: "cancelled" },
      ],
    });
    expect(writer.releaseDispatchResourceReservations).toHaveBeenCalledOnce();
    expect(insertVoiceOrder).toHaveBeenCalledOnce();
    await h.arm(newRef, ["utt_call-session_3"]);
    const result = await gatewayConfirm(h, newRef, ["utt_call-session_4"]);
    expect(result.data.receipt_status).toBe("succeeded");
    const second = insertVoiceOrder.mock.calls[1]![1];
    expect(second).toMatchObject({
      orderId: result.data.booking_ref,
      passenger: original.passenger,
      serviceProductCode: "taxi_reservation",
      reservationWindowStart: timing.pickup_at,
      bookingRequirements: { luggageCount: 3 },
    });
    expect(second.orderId).not.toBe(booking_ref);
    for (const [operation_ref, id] of [
      [cancel.data.operation_ref, booking_ref],
      [replacement.data.operation_ref, second.orderId],
    ]) {
      expect(
        (await h.run("get_operation_status", { operation_ref })).data,
      ).toMatchObject({ status: "succeeded", resource_ref: id });
    }
  });
  it.each(["unassigned", "timing only", "fits original"])(
    "does not count an ordinary change as replacement (%s)",
    async (mode) => {
      const { h, original, bundle, timing, preview } =
        await dispatchedVoiceTaxi(mode !== "unassigned");
      const writer = cancellationWriter(
        h,
        async () => {},
        mode === "unassigned"
          ? {}
          : {
              assignment: bundle.assignment,
              task: bundle.task,
              dispatchJobs: [bundle.dispatchJob],
            },
      );
      const booking_ref = original.orderId;
      const luggage_count =
        mode === "timing only" ? 1 : mode === "fits original" ? 2 : 3;
      const changes = {
        timing,
        ...(mode === "timing only" ? {} : { luggage_count }),
      };
      if (mode === "unassigned") {
        const edit = await h.run("prepare_booking_change", {
          booking_ref,
          changes,
        });
        expect(edit.data.effect).toBe("change_booking");
      }
      const current = await h.run("get_booking", { booking_ref });
      const change = await h.run("prepare_booking_change", {
        booking_ref,
        task_ref: current.data.replacement_task_ref,
        changes,
      });
      expect(
        (await preview(change.data.task_ref, luggage_count)).outcome,
      ).not.toBe("ok");
      expect(
        (await h.cancellation(change.data.task_ref, booking_ref)).data
          .proposal_ref,
      ).toBeUndefined();
      expect(writer.updateOrderWithCas).not.toHaveBeenCalled();
    },
  );
});

function gatewayChange(h: Harness, changes: object, task?: unknown) {
  const {
    voiceSessionId,
    resourceScopeId,
    routeProfileVersion,
    leaseEpoch,
    sessionVersion,
    inputEpoch,
  } = h.session;
  return gateway(h).executeToolCall({
    toolCall: {
      name: "prepare_booking_change",
      args: { booking_ref: h.order.orderId, task_ref: task, changes },
    },
    trustedContext: {
      voiceSessionId,
      resourceScopeId,
      routeProfileVersion,
      leaseEpoch,
      sessionVersion,
      inputEpoch,
      controlOwner: "ai",
      providerConnectionGeneration: 1,
      providerResponseId: "response_change",
      providerCallId: "call_change",
      executionRef: task ? "edit_replacement" : "edit_order",
      sourceUtteranceRefs: ["utt_call-session_1"],
      lastProcessedInputSequence: 12,
    },
  });
}

async function armedTaxiReplacement(drift?: string, lock?: number) {
  const { h, bundle, timing, preview, insertVoiceOrder } =
    await dispatchedVoiceTaxi();
  const policy = (active: boolean, effectiveUntil: string | null = null) =>
    h.products.upsertRuntimeProfilePolicy({
      runtimeProfileCode: "ordinary_taxi",
      serviceProductCode: "taxi_reservation",
      active,
      effectiveFrom: "2026-01-01T00:00:00Z",
      effectiveUntil,
    });
  if (drift === "window")
    timing.pickup_at = new Date(Date.now() + 301000).toISOString();
  if (drift === "expiry")
    policy(true, new Date(Date.now() + 1000).toISOString());
  if (drift === "offer")
    bundle.assignment.acceptanceDeadline = new Date(
      Date.now() + 1000,
    ).toISOString();
  const invalidate = () => {
    if (drift === "disable") policy(false);
    else vi.advanceTimersByTime(2000);
  };
  let loads = 0;
  let answering = false;
  const writer = cancellationWriter(
    h,
    async () => {
      if (answering && ++loads === lock) invalidate();
    },
    {
      assignment: bundle.assignment,
      task: bundle.task,
      dispatchJobs: [bundle.dispatchJob],
    },
  );
  const change = await gatewayChange(h, { timing, luggage_count: 3 });
  const task = change.data.task_ref;
  expect(change.data.requires_rebooking).toBe(true);
  const replacement = await preview(task);
  expect(replacement.outcome).toBe("ok");
  const cancellation = await h.cancellation(task, h.order.orderId);
  expect(cancellation.outcome).toBe("ok");
  const oldRef = String(cancellation.data.proposal_ref);
  const newRef = String(replacement.data.proposal_ref);
  await h.arm(oldRef, ["utt_call-session_2"]);
  answering = true;
  return {
    h,
    task,
    oldRef,
    newRef,
    writer,
    insertVoiceOrder,
    invalidate,
    cancelOp: cancellation.data.operation_ref,
    createOp: replacement.data.operation_ref,
    cancel: () => gatewayConfirm(h, oldRef, ["utt_call-session_3"]),
  };
}

describe("Codex review of 29162cf4c", () => {
  describe.each(["window", "disable", "expiry"])("saleability %s", (drift) => {
    it.each(["before", "lock", "last read", "after", "stable"])(
      "checks at %s",
      async (phase) => {
        vi.useFakeTimers({ toFake: ["Date"] });
        try {
          const {
            h,
            writer,
            cancel,
            newRef,
            insertVoiceOrder,
            invalidate,
            cancelOp,
            createOp,
          } = await armedTaxiReplacement(
            drift,
            phase === "lock" ? 1 : phase === "last read" ? 2 : undefined,
          );
          if (phase === "before") invalidate();
          const first = await cancel();
          const committed = phase === "after" || phase === "stable";
          if (phase === "after") invalidate();
          if (first.data.status === "cancelled") {
            await h.arm(newRef, ["utt_call-session_3"]);
            const second = await gatewayConfirm(h, newRef, [
              "utt_call-session_4",
            ]);
            expect(second.data.receipt_status).toBe(
              phase === "stable" ? "succeeded" : "failed",
            );
            if (phase !== "stable") {
              expect(second.data).toMatchObject({
                cancellation_operation_ref: cancelOp,
                operation_ref: createOp,
              });
              expect(second.error_code).toBe(
                drift === "window"
                  ? "PICKUP_NOT_SERVICEABLE"
                  : "CAPABILITY_UNAVAILABLE",
              );
            }
          }
          expect
            .soft(writer.updateOrderWithCas)
            .toHaveBeenCalledTimes(Number(committed));
          expect
            .soft(writer.releaseDispatchResourceReservations)
            .toHaveBeenCalledTimes(Number(committed));
          expect
            .soft(h.order.status)
            .toBe(committed ? "cancelled" : "assigned");
          expect(insertVoiceOrder).toHaveBeenCalledTimes(
            phase === "stable" ? 2 : 1,
          );
        } finally {
          vi.useRealTimers();
        }
      },
    );
  });

  it("keeps the original if its dispatch offer expires during the final read", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const { writer, cancel } = await armedTaxiReplacement("offer", 2);
      expect((await cancel()).outcome).toBe("rejected");
      expect(writer.updateOrderWithCas).not.toHaveBeenCalled();
      expect(writer.releaseDispatchResourceReservations).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    "timing and bags",
    "bags only",
    "fits two",
    "fits three",
    "unassigned",
    "timing only",
    "reduced",
    "reassigned",
    "version",
    "unknown vehicle",
    "stale registry",
    "registration drift",
    "canonical license",
    "stale task",
    "inactive job",
    "missing deadline",
    "enroute pickup",
    "arrived_pickup",
    "on_trip",
    "proof_pending",
    "departed after readback",
    "accepted",
    "during lock",
  ])("actual dispatched vehicle %s", async (mode) => {
    const { h, bundle, timing } = await dispatchedVoiceTaxi(
      mode !== "unassigned",
    );
    const fits = [
      "accepted",
      "fits two",
      "fits three",
      "canonical license",
      "unassigned",
      "timing only",
    ].includes(mode);
    const late = [
      "reduced",
      "reassigned",
      "version",
      "registration drift",
      "departed after readback",
      "during lock",
    ].includes(mode);
    const capacity = (count: number) =>
      h.updateMatrix((row) => {
        if (row.licenseType === "multi_purpose_taxi")
          row.supportedProducts = ["taxi_realtime", "taxi_reservation"];
        if (row.licenseType === "taxi") row.luggageCapacity = count;
      });
    capacity(
      ["fits three", "stale task", "inactive job", "missing deadline"].includes(
        mode,
      ) || late
        ? 3
        : 2,
    );
    if (mode === "canonical license" || mode === "stale registry") {
      Object.assign(h.vehicleEligibility, {
        regulatoryRegistryService: {
          getVehicleLicenseType: () => "multi_purpose_taxi",
        },
      });
      if (mode === "canonical license") {
        h.registration.licenseType = null;
        h.registration.licenseClass = "multi_taxi";
      }
    }
    if (mode === "stale task") bundle.task.status = "cancelled";
    if (mode === "inactive job") bundle.dispatchJob.status = "failed";
    if (mode === "missing deadline")
      bundle.assignment.acceptanceDeadline = null;
    if (mode === "accepted" || mode === "enroute pickup") {
      bundle.assignment.status = "accepted";
      bundle.task.status = mode === "accepted" ? "accepted" : "enroute_pickup";
      h.order.status =
        mode === "accepted" ? "driver_accepted" : "enroute_pickup";
    }
    if (
      mode === "arrived_pickup" ||
      mode === "on_trip" ||
      mode === "proof_pending"
    ) {
      bundle.assignment.status = "accepted";
      bundle.task.status = mode;
      h.order.status = mode;
    }
    if (mode === "unknown vehicle")
      Object.assign(h.vehicleEligibility, {
        regulatoryRegistryService: { getVehicleLicenseType: () => null },
      });
    const assigned = {
      assignment: bundle.assignment,
      task: bundle.task,
      dispatchJobs: [bundle.dispatchJob],
      assignmentVersion: 1,
    };
    let answering = false;
    const writer = cancellationWriter(
      h,
      async () => {
        if (answering && mode === "during lock") capacity(2);
      },
      mode === "unassigned" ? {} : assigned,
    );
    const { updateOrderWithCas } = attachOrderWriter(h);
    const luggage =
      mode === "fits two" || mode === "accepted"
        ? 2
        : mode === "timing only"
          ? 1
          : 3;
    const edit = await gatewayChange(h, {
      ...(mode === "bags only" ? {} : { timing }),
      ...(mode === "timing only" ? {} : { luggage_count: luggage }),
    });
    if (fits || late) expect(edit.data.effect).toBe("change_booking");
    if (edit.data.proposal_ref) {
      const ref = String(edit.data.proposal_ref);
      await h.arm(ref, ["utt_call-session_2"]);
      if (mode === "reduced") capacity(2);
      if (mode === "reassigned") assigned.assignmentVersion++;
      if (mode === "departed after readback") {
        bundle.assignment.status = "accepted";
        bundle.task.status = "enroute_pickup";
        h.order.status = "enroute_pickup";
      }
      if (mode === "registration drift")
        h.registration.licenseType = "multi_purpose_taxi";
      if (mode === "version")
        h.updateMatrix((row) => {
          if (row.licenseType === "taxi") row.seatCount++;
        });
      answering = true;
      const result = await gatewayConfirm(h, ref, ["utt_call-session_3"]);
      expect.soft(result.data.receipt_status === "succeeded").toBe(fits);
    }
    if (!fits && !late) expect.soft(edit.data.proposal_ref).toBeUndefined();
    for (const [, written] of updateOrderWithCas.mock.calls) {
      if (mode !== "unassigned") {
        const service: OwnedMobilityService = Object.assign(
          Object.create(OwnedMobilityService.prototype),
          { vehicleEligibilityService: h.vehicleEligibility },
        );
        expect
          .soft(
            bookingRequirementFailures(
              written.bookingRequirements!,
              h.vehicleEligibility.resolveRuntimeVehicleCapability(
                bundle.assignment.vehicleId,
              ),
            ),
          )
          .toEqual([]);
        expect
          .soft(
            service["bookingRequirementCandidateAllowed"](
              written,
              bundle.assignment.vehicleId,
            ),
          )
          .toBe(true);
      }
      expect(written.luggageCount).toBe(luggage);
    }
    expect.soft(updateOrderWithCas).toHaveBeenCalledTimes(Number(fits));
    // The kept driver gets the same conditions as the order.
    const synced = writer.updateActiveDispatchBooking.mock.calls;
    expect(synced).toHaveLength(Number(fits && mode !== "unassigned"));
    for (const [, assignment, order] of synced) {
      expect(assignment).toMatchObject({
        assignmentId: bundle.assignment.assignmentId,
        taskId: bundle.task.taskId,
      });
      expect(order.bookingRequirements!.luggageCount).toBe(luggage);
    }
    expect(writer.updateOrderWithCas).not.toHaveBeenCalled();
    expect(writer.releaseDispatchResourceReservations).not.toHaveBeenCalled();
  });

  it.each(["before", "at append", "after", "at append without task"])(
    "orders correction %s against cancellation",
    async (phase) => {
      vi.useFakeTimers({ toFake: ["Date"] });
      try {
        const { h, task, cancel, cancelOp, createOp, newRef, writer } =
          await armedTaxiReplacement();
        const correction = () =>
          gatewayChange(
            h,
            { luggage_count: 4 },
            phase.endsWith("without task") ? undefined : task,
          );
        const commit = async () =>
          expect((await cancel()).data.status).toBe("cancelled");
        if (phase === "before") {
          expect((await correction()).outcome).toBe("ok");
          expect((await cancel()).outcome).toBe("rejected");
          expect(writer.updateOrderWithCas).not.toHaveBeenCalled();
          return;
        }
        if (phase === "after") await commit();
        else {
          const append = h.repo.appendApplicationEvent.bind(h.repo);
          vi.spyOn(h.repo, "appendApplicationEvent").mockImplementation(
            async (...args) => {
              if (args[0].eventType === "booking_replacement_requested")
                await commit();
              return append(...args);
            },
          );
        }
        expect.soft((await correction()).outcome).toBe("rejected");
        expect
          .soft(
            h.events.filter(
              (e) => e.eventType === "booking_replacement_requested",
            ),
          )
          .toHaveLength(1);
        expect
          .soft((await h.present(newRef, ["utt_call-session_3"])).outcome)
          .toBe("ok");
        vi.advanceTimersByTime(121000);
        const data = {
          operation_ref: createOp,
          cancellation_operation_ref: cancelOp,
          submitted: false,
          receipt_status: "rejected",
        };
        expect.soft((await h.present(newRef)).data).toMatchObject(data);
        expect
          .soft(
            (await h.run("get_operation_status", { operation_ref: createOp }))
              .data,
          )
          .toMatchObject({ ...data, status: "rejected" });
        expect(writer.updateOrderWithCas).toHaveBeenCalledOnce();
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it("refuses corrections when the original grant expires waiting for the order lock", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const h = fixture();
      const { oldRef } = await h.pair();
      const grants = await h.repo.listActiveIdentityGrants(
        h.session.voiceSessionId,
        "booking_access",
      );
      grants[0]!.expiresAt = new Date(Date.now() + 1000).toISOString();
      vi.spyOn(h.repo, "listActiveIdentityGrants").mockResolvedValue(grants);
      const orders = h.domain.ownedMobilityRepository;
      const read = orders.findOrderForUpdate;
      vi.spyOn(orders, "findOrderForUpdate").mockImplementation(async () => {
        vi.advanceTimersByTime(2000);
        return read();
      });
      const result = await h.run("prepare_booking_change", {
        booking_ref: "original",
        task_ref: h.proposals.get(oldRef)!.taskRef,
        changes: { luggage_count: 4 },
      });
      expect(result.outcome).toBe("rejected");
      expect(
        h.events.filter((e) => e.eventType === "booking_replacement_requested"),
      ).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(["receipt", "order", "grant", "lease"])(
    "rechecks %s inside the append transaction",
    async (mode) => {
      const h = fixture();
      const { oldRef } = await h.pair();
      const proposal = h.proposals.get(oldRef)!;
      const append = h.repo.appendApplicationEvent.bind(h.repo);
      vi.spyOn(h.repo, "appendApplicationEvent").mockImplementationOnce(
        async (...args) => {
          if (mode === "receipt") {
            Object.assign(h.intents.get(proposal.intentId)!, {
              status: "committed",
              boundOrderId: "original",
            });
            expect(proposal.status).toBe("prepared");
          }
          if (mode === "order") h.order.aggregateVersion++;
          if (mode === "grant") h.access.active = false;
          if (mode === "lease") h.session.leaseEpoch++;
          return append(...args);
        },
      );
      const result = await h.run("prepare_booking_change", {
        booking_ref: "original",
        task_ref: proposal.taskRef,
        changes: { luggage_count: 4 },
      });
      expect(result.outcome).toBe("rejected");
      expect(
        h.events.filter((e) => e.eventType === "booking_replacement_requested"),
      ).toHaveLength(1);
      if (mode === "receipt")
        expect((await h.preview(proposal.taskRef)).outcome).toBe("rejected");
      expect(h.cancel).not.toHaveBeenCalled();
    },
  );

  it("offers both steps when another class fits both products but the actual dispatch cannot carry the new load", async () => {
    const { h, bundle, timing, preview, insertVoiceOrder } =
      await dispatchedVoiceTaxi();
    h.updateMatrix((row) => {
      if (row.licenseType === "multi_purpose_taxi")
        row.supportedProducts = ["taxi_realtime", "taxi_reservation"];
    });
    const writer = cancellationWriter(h, async () => {}, {
      assignment: bundle.assignment,
      task: bundle.task,
      dispatchJobs: [bundle.dispatchJob],
    });
    const change = await gatewayChange(h, { timing, luggage_count: 3 });
    expect(change.data.requires_rebooking).toBe(true);
    const task = change.data.task_ref;
    const next = await preview(task);
    expect(next.outcome).toBe("ok");
    const old = await h.cancellation(task, h.order.orderId);
    const oldRef = String(old.data.proposal_ref);
    const newRef = String(next.data.proposal_ref);
    expect(writer.updateOrderWithCas).not.toHaveBeenCalled();
    await h.arm(oldRef, ["utt_call-session_2"]);
    expect(
      (await gatewayConfirm(h, oldRef, ["utt_call-session_3"])).data.status,
    ).toBe("cancelled");
    expect(writer.releaseDispatchResourceReservations).toHaveBeenCalledOnce();
    expect(insertVoiceOrder).toHaveBeenCalledOnce();
    await h.arm(newRef, ["utt_call-session_3"]);
    expect(
      (await gatewayConfirm(h, newRef, ["utt_call-session_4"])).data
        .receipt_status,
    ).toBe("succeeded");
    expect(insertVoiceOrder.mock.calls[1]![1]).toMatchObject({
      serviceProductCode: "taxi_reservation",
      luggageCount: 3,
    });
  });
});

describe("Gemini F1 cancellation receipt recovery", () => {
  it.each(["preview", "change", "refresh"])(
    "retries via %s after a consumed cancellation fails",
    async (entry) => {
      const h = fixture();
      const { oldRef, newRef } = await h.pair();
      const cancel = h.proposals.get(oldRef)!;
      const create = h.proposals.get(newRef)!;
      const phone = h.caller.phone;
      await h.arm(oldRef);
      h.caller.phone = "";
      const failure = await h.confirm(oldRef);
      h.caller.phone = phone;
      expect(failure).toMatchObject({
        outcome: "rejected",
        data: {
          operation_ref: cancel.operationRef,
          receipt_status: "failed",
          effect: "cancel_booking",
        },
      });
      expect(cancel.status).toBe("consumed");
      expect(h.order.status).toBe("created");
      const status = async () =>
        (
          await h.run("get_operation_status", {
            operation_ref: cancel.operationRef,
          })
        ).data;
      const original = await status();
      expect(original).toMatchObject({ status: "failed" });
      expect((await h.confirm(oldRef)).outcome).toBe("rejected");
      expect((await h.cancellation(cancel.taskRef)).outcome).toBe("rejected");

      let task = cancel.taskRef;
      if (entry === "refresh") {
        h.order.aggregateVersion++;
        const stale = await h.run("prepare_booking_change", {
          booking_ref: "original",
          task_ref: task,
          changes: { passenger_count: 3 },
        });
        expect(stale.error_code).toBe("ORDER_VERSION_CHANGED");
      }
      const lookup = vi.spyOn(h.repo, "findOperationReceiptByExecutionRef");
      if (entry !== "preview") {
        const changed = await h.change({ timing: { mode: "on_demand" } });
        expect(changed).toMatchObject({
          outcome: "ok",
          data: {
            requires_rebooking: true,
            order_version: h.order.aggregateVersion,
          },
        });
        task = String(changed.data.task_ref);
        expect(task === cancel.taskRef).toBe(entry === "change");
        if (entry === "refresh")
          expect((await h.preview(cancel.taskRef)).outcome).toBe("rejected");
      }
      const preview = await h.preview(task);
      expect(preview).toMatchObject({
        outcome: "ok",
        data: { effect: "create_booking" },
      });
      expect(lookup).toHaveBeenCalledWith(
        h.session.voiceSessionId,
        cancel.operationRef,
        h.tx,
      );
      const retry = await h.cancellation(task);
      expect(retry).toMatchObject({
        outcome: "ok",
        data: {
          effect: "cancel_booking",
          replacement_proposal_ref: preview.data.proposal_ref,
        },
      });
      expect(
        new Set([
          cancel.operationRef,
          create.operationRef,
          retry.data.operation_ref,
          preview.data.operation_ref,
        ]).size,
      ).toBe(4);
      expect((await h.present(newRef)).outcome).not.toBe("ok");
      expect((await h.confirm(newRef, "yes-create")).outcome).toBe("rejected");
      expect(h.cancel).not.toHaveBeenCalled();
      expect(h.create).not.toHaveBeenCalled();
      expect(h.order.status).toBe("created");
      expect(await status()).toEqual(original);

      const nextCancel = String(retry.data.proposal_ref);
      await h.arm(nextCancel, ["utt_call-session_2"]);
      const confirm = () =>
        gatewayConfirm(h, nextCancel, ["utt_call-session_3"]);
      expect((await confirm()).data.status).toBe("cancelled");
      expect((await confirm()).data.idempotent_replay).toBe(true);
      expect((await h.present(newRef)).outcome).not.toBe("ok");
      expect(h.cancel).toHaveBeenCalledOnce();
      expect(h.create).not.toHaveBeenCalled();
      const nextCreate = String(preview.data.proposal_ref);
      await h.arm(nextCreate, ["utt_call-session_3"]);
      const created = await gatewayConfirm(h, nextCreate, [
        "utt_call-session_4",
      ]);
      expect(created.data.receipt_status).toBe("succeeded");
      expect(h.create).toHaveBeenCalledOnce();
      expect(await status()).toEqual(original);
    },
  );

  it.each(["succeeded", "pending", "accepted", "missing", "rejected"])(
    "checks a consumed cancellation with %s receipt before superseding either step",
    async (state) => {
      const h = fixture();
      const { oldRef } = await h.pair();
      const cancel = h.proposals.get(oldRef)!;
      // Keep the order active so an order-state guard cannot mask a missing receipt check.
      cancel.status = "consumed";
      if (state === "accepted")
        h.intents.get(cancel.intentId)!.status = "accepted";
      else if (state !== "missing")
        h.access.receipt = { intentId: cancel.intentId, status: state };
      const receipt = await h.repo.findOperationReceiptByExecutionRef(
        h.session.voiceSessionId,
        cancel.operationRef,
      );
      expect(receipt?.state ?? "missing").toBe(state);
      const before = h.events.length;
      const preview = await h.preview(cancel.taskRef);
      const change = await h.change({ timing: { mode: "on_demand" } });
      if (state === "rejected") {
        expect(preview.outcome).toBe("ok");
        expect(change.outcome).toBe("ok");
      } else {
        expect(preview.error_code).toBe("RESOURCE_NOT_ACCESSIBLE");
        expect(change.error_code).toBe("ORDER_VERSION_CHANGED");
        expect(h.events).toHaveLength(before);
      }
      expect(h.cancel).not.toHaveBeenCalled();
      expect(h.create).not.toHaveBeenCalled();
    },
  );
});
