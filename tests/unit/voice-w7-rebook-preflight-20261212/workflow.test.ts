import { describe, expect, it, vi } from "vitest";
import { computePayloadHash } from "../../../apps/api/src/common/idempotency/canonical-json";
import { fixture } from "./fixture";

describe("VA-B11 guarded replacement through the production voice ports", () => {
  it("qualifies another product, confirms cancellation only, then creates once on a fresh answer", async () => {
    const h = fixture();
    const { oldRef, newRef } = await h.pair();
    const old = h.proposals.get(oldRef)!;
    const next = h.proposals.get(newRef)!;
    expect(old.taskRef).toBe(next.taskRef);
    expect(old.intentId).not.toBe(next.intentId);
    expect(old.operationRef).not.toBe(next.operationRef);
    expect(next.resourceVersions).toEqual({ original: "3" });
    expect(h.order.serviceProductCode).toBe("enterprise_dispatch");
    expect(old.authoritativeReadback).toContain("75 元");
    expect(old.authoritativeReadback).toContain(h.order.cancelableUntil);
    expect(old.authoritativeReadback).toContain("另行確認重訂");
    expect(old.authoritativeReadback).toContain("不保證成功");
    expect(old.authoritativeReadback).toContain("乘客 3 位");
    expect((await h.present(newRef)).error_code).toBe("CAPABILITY_UNAVAILABLE");
    expect(h.cancel).not.toHaveBeenCalled();
    await h.arm(oldRef);
    expect((await h.confirm(oldRef, "request")).outcome).toBe("rejected");
    const cancelled = await h.confirm(oldRef);
    expect(cancelled.data).toMatchObject({
      effect: "cancel_booking",
      booking_ref: "original",
      status: "cancelled",
      replacement_status: "awaiting_separate_confirmation",
      replacement_proposal_ref: newRef,
    });
    expect((await h.confirm(oldRef)).data.idempotent_replay).toBe(true);
    expect(h.cancel).toHaveBeenCalledOnce();
    expect(h.create).not.toHaveBeenCalled();
    const receipt = (operation: string) =>
      h.repo.findOperationReceiptByExecutionRef(
        h.session.voiceSessionId,
        operation,
      );
    expect(await receipt(old.operationRef)).toMatchObject({
      state: "succeeded",
      effect: "cancel_booking",
      resourceRef: "original",
    });
    expect(await receipt(next.operationRef)).toBeNull();
    await h.arm(newRef, ["request", "yes-cancel"]);
    expect((await h.confirm(newRef)).outcome).toBe("rejected");
    const created = await h.confirm(newRef, "yes-create");
    expect(created.data).toMatchObject({
      effect: "create_booking",
      receipt_status: "succeeded",
    });
    expect((await h.confirm(newRef, "yes-create")).data.idempotent_replay).toBe(
      true,
    );
    expect(h.create).toHaveBeenCalledOnce();
    expect(h.create.mock.calls[0]?.[0]).toMatchObject({
      voiceIntentId: next.intentId,
      serviceProductCode: "taxi_realtime",
      bookingRequirements: { passengerCount: 3 },
      bookingQualification: { scopeVersion: 7 },
    });
    expect(h.commands).toHaveLength(1);
    expect(h.enqueue).toHaveBeenCalledTimes(3);
    expect(await receipt(next.operationRef)).toMatchObject({
      state: "succeeded",
      resourceRef: created.data.booking_ref,
    });
    expect(created.data.booking_ref).not.toBe("original");
  });

  it.each(["cancel", "create"])(
    "leaves the %s confirmation unconsumed on abort during the transaction",
    async (step) => {
      const h = fixture();
      const { oldRef, newRef } = await h.pair();
      if (step === "create") {
        await h.arm(oldRef);
        expect((await h.confirm(oldRef)).data.status).toBe("cancelled");
        expect(h.access.links).toContainEqual(
          expect.objectContaining({
            resourceRef: "original",
            ownershipSource: "grant_bound_operation",
          }),
        );
      }
      const ref = step === "create" ? newRef : oldRef;
      const slot = await h.arm(ref);
      const abort = new AbortController();
      const grants = h.repo.listActiveIdentityGrants.bind(h.repo);
      vi.spyOn(h.repo, "listActiveIdentityGrants").mockImplementationOnce(
        async (...args) => {
          expect(args[2]).toBeDefined();
          abort.abort();
          return grants(...args);
        },
      );
      const result = await h.run(
        "respond_to_confirmation",
        { proposal_ref: ref, decision: "confirm" },
        [step === "create" ? "utt_call-session_3" : "utt_call-session_2"],
        abort.signal,
      );
      expect(result.error_code).toBe("NEWER_INPUT_PENDING");
      expect(slot.state).toBe("awaiting_answer");
      expect(h.proposals.get(ref)?.status).toBe("awaiting_confirmation");
      expect(h.cancel).toHaveBeenCalledTimes(step === "create" ? 1 : 0);
      expect(h.create).not.toHaveBeenCalled();
    },
  );

  // A plan stored before plans named the owner of the scope names none. The
  // scope row can also be given to others without a new scope version.
  it.each([
    ["cancel", "no owner"],
    ["cancel", "another owner"],
    ["create", "no owner"],
    ["create", "another owner"],
  ])(
    "stops at the %s confirmation when the new plan names %s",
    async (step, named) => {
      const h = fixture();
      const { oldRef, newRef } = await h.pair();
      const spoil = () => {
        if (named === "another owner")
          return Object.assign(h.scope, { operatingUnitId: "unit_b" });
        const plan = h.proposals.get(newRef)!;
        const cancellation = h.proposals.get(oldRef)!;
        expect(plan.payload.scopeOwner).toEqual({
          brandId: "brand",
          operatingUnitId: null,
        });
        delete plan.payload.scopeOwner;
        plan.payloadHash = computePayloadHash(plan.payload);
        cancellation.payload.replacementHash = plan.payloadHash;
        cancellation.payloadHash = computePayloadHash(cancellation.payload);
        for (const slot of h.slots.values())
          slot.snapshot_hash = cancellation.payloadHash;
      };
      if (step === "cancel") spoil();
      await h.arm(oldRef);
      const cancelled = await h.confirm(oldRef);
      if (step === "cancel") {
        // The new booking could not follow, so the original order stays.
        expect(cancelled.error_code).toBe("CAPABILITY_UNAVAILABLE");
        expect(h.cancel).not.toHaveBeenCalled();
        expect(h.order.status).toBe("created");
      } else {
        expect(cancelled.data.status).toBe("cancelled");
        spoil();
        await h.arm(newRef);
        const created = await h.confirm(newRef, "yes-create");
        expect(created.error_code).toBe("RESOURCE_NOT_ACCESSIBLE");
        expect(created.error_message).toContain("服務範圍已變動");
      }
      expect(h.create).not.toHaveBeenCalled();
      expect(h.commands).toHaveLength(0);
    },
  );

  it("requires the preflight grant when preparing cancellation", async () => {
    const h = fixture();
    const request = await h.change({ timing: { mode: "on_demand" } });
    const task = request.data.task_ref;
    expect((await h.preview(task)).outcome).toBe("ok");
    h.access.grantRef = "different-grant";
    const blocked = await h.cancellation(task);
    expect(blocked.outcome).toBe("rejected");
    expect(blocked.data.proposal_ref).toBeUndefined();
    expect(h.proposals.size).toBe(1);
    expect(h.cancel).not.toHaveBeenCalled();
  });

  it("preserves ordinary edits and standalone cancellations and isolates other orders", async () => {
    const h = fixture();
    h.order.serviceBucket = "standard_taxi";
    h.order.serviceProductCode = "taxi_realtime";
    h.order.runtimeProfileCode = "ordinary_taxi";
    const edit = await h.run("prepare_booking_change", {
      booking_ref: "original",
      changes: { passenger_count: 2 },
    });
    expect(edit.data.effect).toBe("change_booking");
    const before = await h.cancellation();
    await h.arm(String(before.data.proposal_ref));
    await h.change();
    expect((await h.confirm(String(before.data.proposal_ref))).outcome).toBe(
      "rejected",
    );
    const separate = await h.cancellation(undefined, "other");
    expect(separate.data.effect).toBe("cancel_booking");
    const plain = fixture();
    const alone = await plain.cancellation();
    await plain.arm(String(alone.data.proposal_ref));
    expect(
      (await plain.confirm(String(alone.data.proposal_ref))).data.status,
    ).toBe("cancelled");
  });

  it("keeps the original if the caller phone disappears after the cancellation readback", async () => {
    const h = fixture();
    const { oldRef } = await h.pair();
    await h.arm(oldRef);
    h.caller.phone = "";
    const result = await h.confirm(oldRef);
    expect(result.outcome).toBe("rejected");
    expect(result.error_code).toBe("CAPABILITY_UNAVAILABLE");
    expect(result.error_message).toContain("未取消原訂單");
    expect(h.order.status).toBe("created");
    expect(h.cancel).not.toHaveBeenCalled();
    expect(h.create).not.toHaveBeenCalled();
    expect(h.commands).toHaveLength(0);
  });

  it("allows a standalone cancellation if the caller phone disappears after playback", async () => {
    const h = fixture();
    const prepared = await h.cancellation();
    const ref = String(prepared.data.proposal_ref);
    await h.arm(ref);
    h.caller.phone = "";
    expect((await h.confirm(ref)).data.status).toBe("cancelled");
    expect(h.cancel).toHaveBeenCalledOnce();
    expect(h.create).not.toHaveBeenCalled();
  });

  it("routes a business vehicle change to preflight even without a task hint", async () => {
    const h = fixture();
    const result = await h.run("prepare_booking_change", {
      booking_ref: "original",
      changes: { passenger_count: 3 },
    });
    expect(result.data.requires_rebooking).toBe(true);
    expect(result.data.proposal_ref).toBeUndefined();
    expect((await h.cancellation(result.data.task_ref)).error_code).toBe(
      "CAPABILITY_UNAVAILABLE",
    );
  });

  it("refuses the actual six-person accessible van and any attempted downgrade", async () => {
    const h = fixture();
    h.order.serviceBucket = "standard_taxi";
    h.order.serviceProductCode = "taxi_realtime";
    h.order.runtimeProfileCode = "ordinary_taxi";
    const changes = {
      passenger_count: 6,
      required_capabilities: ["wheelchair"],
    };
    const change = await h.change({
      ...changes,
      timing: { mode: "on_demand" },
    });
    const task = change.data.task_ref;
    for (const args of [
      changes,
      { ...changes, product_preference: "accessible_van" },
      { passenger_count: 3 },
    ]) {
      expect((await h.preview(task, args)).outcome).not.toBe("ok");
    }
    expect((await h.cancellation(task)).outcome).not.toBe("ok");
    expect((await h.cancellation()).outcome).not.toBe("ok");
    expect(h.proposals.size).toBe(0);
    expect(h.cancel).not.toHaveBeenCalled();
  });

  it("supersedes a previously armed plan even when a corrected preflight fails", async () => {
    const h = fixture();
    const { oldRef, newRef } = await h.pair();
    await h.arm(oldRef);
    const task = h.proposals.get(newRef)!.taskRef;
    const corrected = await h.preview(task, {
      product_preference: "accessible_van",
    });
    expect(corrected.outcome).toBe("unavailable");
    expect((await h.confirm(oldRef)).outcome).toBe("rejected");
    expect(h.cancel).not.toHaveBeenCalled();
  });

  it.each([
    "inactive",
    "area",
    "capacity",
    "capability",
    "point",
    "same product",
    "no phone",
    "unlisted",
  ])("does not offer a cancellation for %s", async (mode) => {
    const h = fixture();
    if (mode === "inactive") h.setActive(false);
    if (mode === "area") h.pickup.address.lat = 0;
    if (mode === "no phone") h.caller.phone = "";
    if (mode === "same product") h.order.serviceProductCode = "taxi_realtime";
    const args =
      mode === "capacity"
        ? { passenger_count: 5 }
        : mode === "capability"
          ? { required_capabilities: ["wheelchair"] }
          : mode === "point"
            ? { pickup_point_ref: "unknown" }
            : {};
    const request = await h.change({ ...args, timing: { mode: "on_demand" } });
    const result = await h.preview(
      request.data.task_ref,
      mode === "unlisted" ? { product_preference: "van" } : args,
    );
    expect(result.error_code).toBe("CAPABILITY_UNAVAILABLE");
    expect((await h.cancellation(request.data.task_ref)).outcome).toBe(
      "rejected",
    );
    expect(h.cancel).not.toHaveBeenCalled();
  });

  it("rejects other orders, wrong tasks, obsolete versions and an unrelated booking preview", async () => {
    const h = fixture();
    const request = await h.change({ timing: { mode: "on_demand" } });
    const task = request.data.task_ref;
    expect((await h.preview(task)).outcome).toBe("ok");
    expect((await h.cancellation(task, "other")).outcome).not.toBe("ok");
    expect((await h.cancellation("another-task")).outcome).not.toBe("ok");
    const other = await h.preview(undefined);
    expect((await h.cancellation(other.data.task_ref)).outcome).not.toBe("ok");
    h.order.aggregateVersion++;
    expect((await h.cancellation(task)).error_code).toBe(
      "ORDER_VERSION_CHANGED",
    );
    expect((await h.preview(task)).error_code).toBe("ORDER_VERSION_CHANGED");
  });

  it.each([
    "readback",
    "snapshot",
    "stale readback",
    "legacy readback version",
    "missing cancellation payload",
    "missing replacement payload",
    "proposal version",
    "intent",
    "other call",
    "no authorization",
    "scope",
    "lease",
    "location",
    "product",
    "locked version",
    "fee",
    "superseded",
    "expiry",
  ])("keeps original when %s changes after playback", async (mode) => {
    const h = fixture();
    const { oldRef, newRef } = await h.pair();
    const slot = await h.arm(oldRef);
    const next = h.proposals.get(newRef)!;
    switch (mode) {
      case "readback":
        slot.evidence = {};
        break;
      case "legacy readback version":
        next.readbackVersion = "rebook-v1";
        break;
      case "stale readback":
        h.proposals.get(oldRef)!.authoritativeReadback = "取消這張訂單嗎？";
        break;
      case "missing cancellation payload":
        Reflect.deleteProperty(h.proposals.get(oldRef)!, "payload");
        break;
      case "missing replacement payload":
        Reflect.deleteProperty(next, "payload");
        break;
      case "snapshot":
        slot.snapshot_hash = "wrong";
        break;
      case "proposal version":
        next.proposalVersion++;
        break;
      case "intent":
        h.intents.get(next.intentId)!.action = "cancel_booking";
        break;
      case "other call":
        h.session.callId = "foreign";
        break;
      case "no authorization":
        h.authorized.splice(0, 1);
        break;
      case "scope":
        h.scope.version++;
        break;
      case "lease":
        h.session.leaseEpoch++;
        break;
      case "location":
        h.pickup.address.lat += 0.001;
        break;
      case "product":
        h.setActive(false);
        break;
      case "locked version":
        h.locked.override = { aggregateVersion: 4 };
        break;
      case "fee":
        h.order.cancellationFeeMinor++;
        break;
      case "superseded":
        await h.change({ passenger_count: 6 });
        break;
      case "expiry":
        vi.useFakeTimers();
        vi.advanceTimersByTime(121000);
        break;
    }
    try {
      expect((await h.confirm(oldRef)).outcome).toBe("rejected");
      expect(h.order.status).toBe("created");
      expect(h.commands).toHaveLength(0);
      expect(h.create).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not consume an unanswered readback, including a rejected or corrected one", async () => {
    const h = fixture();
    const { oldRef } = await h.pair();
    await h.present(oldRef);
    expect((await h.confirm(oldRef)).error_code).toBe("CONFIRMATION_NOT_ARMED");
    await h.arm(oldRef);
    await h.run("respond_to_confirmation", {
      proposal_ref: oldRef,
      decision: "correct",
    });
    expect((await h.confirm(oldRef)).outcome).toBe("rejected");
    expect(h.cancel).not.toHaveBeenCalled();
  });

  it.each([
    "stale version",
    "missing confirmation",
    "foreign receipt",
    "expired grant",
  ])("will not reuse a cancellation for rebooking with %s", async (mode) => {
    const h = fixture();
    const { oldRef, newRef } = await h.pair();
    const slot = await h.arm(oldRef);
    expect((await h.confirm(oldRef)).data.status).toBe("cancelled");
    await h.arm(newRef);
    if (mode === "stale version") h.order.aggregateVersion++;
    if (mode === "missing confirmation")
      h.slots.delete(String(slot.confirmation_id));
    if (mode === "foreign receipt")
      h.intents.get(h.proposals.get(oldRef)!.intentId)!.boundOrderId = "other";
    if (mode === "expired grant") {
      h.authorized.splice(0, 1);
      expect((await h.confirm(oldRef)).outcome).toBe("rejected");
    }
    expect((await h.confirm(newRef, "yes-create")).outcome).toBe("rejected");
    expect(h.create).not.toHaveBeenCalled();
    expect(h.cancel).toHaveBeenCalledOnce();
  });

  it.each([
    ["withdrawn product", "CAPABILITY_UNAVAILABLE"],
    ["missing caller phone", "IDENTITY_REQUIRED"],
  ])(
    "reports separate receipts for %s after the second readback",
    async (reason, errorCode) => {
      const h = fixture();
      const { oldRef, newRef } = await h.pair();
      await h.arm(oldRef);
      expect((await h.confirm(oldRef)).data.status).toBe("cancelled");
      await h.arm(newRef);
      if (reason === "missing caller phone") h.caller.phone = "";
      else h.setActive(false);
      const result = await h.confirm(newRef, "yes-create");
      expect(result.outcome).toBe("rejected");
      expect(result.error_code).toBe(errorCode);
      const cancelled = h.proposals.get(oldRef)!.operationRef;
      const failed = h.proposals.get(newRef)!.operationRef;
      expect(cancelled).not.toBe(failed);
      expect(result.data).toMatchObject({
        original_booking_ref: "original",
        original_status: "cancelled",
        cancellation_operation_ref: cancelled,
        operation_ref: failed,
        receipt_status: "failed",
      });
      expect(h.order.status).toBe("cancelled");
      expect(h.cancel).toHaveBeenCalledOnce();
      expect(h.create).not.toHaveBeenCalled();
      expect(h.commands).toHaveLength(0);
      const receipt = (ref: string) =>
        h.repo.findOperationReceiptByExecutionRef(
          h.session.voiceSessionId,
          ref,
        );
      expect(await receipt(cancelled)).toMatchObject({
        effect: "cancel_booking",
        state: "succeeded",
        resourceRef: "original",
      });
      expect(await receipt(failed)).toMatchObject({
        effect: "create_booking",
        state: "failed",
      });
      expect(result.error_message).toContain("原單已取消");
      expect(result.error_message).toContain("未建立新單");
      if (reason === "missing caller phone") {
        expect(result.error_message).toContain("電話");
        expect(result.error_message).toContain("分別查詢");
      }
    },
  );
});
