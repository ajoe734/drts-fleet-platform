import { describe, expect, it, vi } from "vitest";
import { VoiceBookingAuthorizationService } from "../../../apps/api/src/modules/voice-booking/voice-booking-authorization.service";
import { VoiceDomainToolPorts } from "../../../apps/api/src/modules/voice-booking/voice-domain-tool-ports";
import { VoiceToolGatewayService } from "../../../apps/api/src/modules/voice-booking/voice-tool-gateway.service";
import { fixture } from "../voice-w7-rebook-preflight-20261212/fixture";

async function journey() {
  const h = fixture();
  const { repo, session } = h;
  // Extend the preflight storage double with transaction metadata and the
  // session version increment performed when consuming an answer.
  Object.assign(repo["databaseService"]!, {
    getActiveTransactionClient: () => undefined,
  });
  const query = h.tx.query;
  const readOnly = vi.fn();
  h.tx.query = async (sql, params) => {
    if (sql.includes("SET TRANSACTION") && sql.includes("READ ONLY")) {
      readOnly();
      return { rows: [] };
    }
    if (
      sql.includes("UPDATE voice.session") &&
      sql.includes("session_version = session_version + 1")
    )
      session.sessionVersion++;
    return query(sql, params);
  };
  const { oldRef, newRef } = await h.pair();
  const cancelOp = h.proposals.get(oldRef)!.operationRef;
  const createOp = h.proposals.get(newRef)!.operationRef;
  await h.arm(oldRef);
  expect((await h.confirm(oldRef)).data.status).toBe("cancelled");
  await h.arm(newRef);
  const source = "utt_call-session_3";
  const proof = h.speech(source);
  let sequence = 0;
  function call(operationRef?: string, overrides = {}) {
    const {
      voiceSessionId,
      resourceScopeId,
      routeProfileVersion,
      leaseEpoch,
      sessionVersion,
      inputEpoch,
      controlOwner,
    } = session;
    const claims = {
      voiceSessionId,
      resourceScopeId,
      routeProfileVersion,
      leaseEpoch,
      scopes: ["session_execute", "order_read_bound"],
    };
    // Reconnect with no in-memory ports, command service, or order writer.
    const ports = operationRef
      ? new VoiceDomainToolPorts({} as never, undefined, undefined, {
          repository: repo,
        } as never)
      : h.ports;
    const gateway = new VoiceToolGatewayService(
      { authenticate: async () => claims } as never,
      repo,
      new VoiceBookingAuthorizationService(repo),
      ports,
      {
        headers: {},
        deadline: Date.now() + 5000,
        signal: new AbortController().signal,
      },
    );
    return gateway.executeToolCall({
      toolCall: operationRef
        ? {
            name: "get_operation_status",
            args: { operation_ref: operationRef },
          }
        : {
            name: "respond_to_confirmation",
            args: { proposal_ref: newRef, decision: "confirm" },
          },
      trustedContext: {
        voiceSessionId,
        resourceScopeId,
        routeProfileVersion,
        leaseEpoch,
        sessionVersion,
        inputEpoch,
        controlOwner,
        providerConnectionGeneration: 1,
        providerResponseId: "response",
        providerCallId: "provider-call",
        executionRef: "exec_" + ++sequence,
        lastProcessedInputSequence: 12,
        sourceUtteranceRefs: operationRef ? [] : [source],
        ...(operationRef ? {} : proof),
        ...overrides,
      },
    });
  }
  const tracking = () =>
    h.events.filter((e) => e.eventType.startsWith("rebook_followup_"));
  return { ...h, call, tracking, cancelOp, createOp, readOnly, newRef };
}

describe("VA-B11 cross-product tracking through the gateway", () => {
  it("returns a separate durable receipt on failure and recovers it across callback and handoff", async () => {
    const h = await journey();
    h.caller.phone = "";
    const result = await h.call();
    expect(result.outcome).toBe("rejected");
    expect(result.data.receipt_status).toBe("failed");
    expect(h.tracking()).toHaveLength(1);
    const ref = h.tracking()[0]!.eventRef;
    expect([h.cancelOp, h.createOp]).not.toContain(ref);
    const pair = {
      original_status: "cancelled",
      cancellation_operation_ref: h.cancelOp,
      replacement_operation_ref: h.createOp,
      replacement_status: "failed",
      followup_ref: ref,
      followup_status: "pending",
      message: "原訂單已取消。新訂單建立失敗。已登記後續追蹤。",
    };
    expect(result.data).toMatchObject(pair);
    expect(result.error_message).toContain("已登記後續追蹤");
    const replay = await h.call();
    expect(replay.outcome).toBe("rejected");
    expect(replay.data).toMatchObject(pair);
    const snapshot = structuredClone(h.events);
    h.session.leaseEpoch += 2;
    h.session.sessionVersion += 2;
    for (const op of [h.createOp, h.cancelOp]) {
      const read = await h.call(op);
      expect(read.data).toMatchObject({
        ...pair,
        operation_ref: op,
        status: op === h.cancelOp ? "succeeded" : "failed",
      });
    }
    expect(h.readOnly).toHaveBeenCalled();
    expect(h.events).toEqual(snapshot);
    expect(h.cancel).toHaveBeenCalledOnce();
    expect(h.create).not.toHaveBeenCalled();
  });

  it("persists outside the receipt rollback, then resolves only once after an explicit retry", async () => {
    const h = await journey();
    h.faults.createReceipt = true;
    await expect(h.call()).rejects.toThrow("receipt write failed");
    expect(h.order.status).toBe("cancelled");
    expect(h.commands).toHaveLength(0);
    expect(h.tracking()).toHaveLength(1);
    const ref = h.tracking()[0]!.eventRef;
    expect((await h.call(h.createOp)).data).toMatchObject({
      status: "drafting",
      replacement_status: "unknown",
      followup_ref: ref,
      message: "原訂單已取消。新訂單的建立結果待確認。已登記後續追蹤。",
    });
    h.faults.createReceipt = false;
    const success = await h.call();
    const closed = {
      followup_ref: ref,
      followup_status: "resolved",
      replacement_status: "succeeded",
      message: "原訂單已取消。新訂單已建立。後續追蹤已完成。",
    };
    const completedProjection = h.events.find(
      (event) => event.eventType === "create_booking_completed",
    )?.publicProjection;
    const expectedCommittedProjection = {
      effect: "create_booking",
      booking_ref: success.data.booking_ref,
      operation_ref: h.createOp,
      task_ref: h.proposals.get(h.newRef)!.taskRef,
      status: "created",
      receipt_status: "succeeded",
    };
    const expectedTracking = {
      original_booking_ref: h.order.orderId,
      original_status: "cancelled",
      cancellation_operation_ref: h.cancelOp,
      replacement_operation_ref: h.createOp,
      ...closed,
    };
    expect(typeof success.data.booking_ref).toBe("string");
    expect(String(success.data.booking_ref).length).toBeGreaterThan(0);
    expect(completedProjection).toEqual(expectedCommittedProjection);
    expect(success.data).toEqual({
      ...expectedCommittedProjection,
      ...expectedTracking,
    });
    for (const field of ["followup_ref", "followup_status", "message"]) {
      expect(completedProjection).not.toHaveProperty(field);
    }
    expect((await h.call(ref)).data).toMatchObject({
      ...closed,
      status: "resolved",
    });
    expect((await h.call()).data).toMatchObject({
      ...closed,
      idempotent_replay: true,
      booking_ref: success.data.booking_ref,
    });
    expect((await h.call(h.cancelOp)).data).toMatchObject(closed);
    expect(h.tracking()).toHaveLength(2);
    expect(h.tracking()[1]?.causationRef).toBe(ref);
    expect(h.commands).toHaveLength(1);
    expect(h.cancel).toHaveBeenCalledOnce();
    expect(h.enqueue).toHaveBeenCalledTimes(3);
  });

  it("does not open a follow-up before the second answer or on immediate success", async () => {
    const h = await journey();
    const invalid = await h.call(undefined, { sourceUtteranceRefs: [] });
    expect(invalid.outcome).toBe("rejected");
    expect(h.tracking()).toEqual([]);
    expect((await h.call()).data).toMatchObject({
      original_status: "cancelled",
      replacement_status: "succeeded",
      followup_status: "not_needed",
    });
    expect((await h.call(h.createOp)).data.followup_ref).toBeUndefined();
    expect(h.tracking()).toEqual([]);
    expect(h.commands).toHaveLength(1);
  });

  it("reconciles a failed confirmation transaction with no fabricated creation receipt", async () => {
    const h = await journey();
    h.caller.phone = "";
    vi.spyOn(h.repo, "bindIntentResource").mockRejectedValueOnce(
      new Error("intent unavailable"),
    );
    const result = await h.call();
    expect(result).toMatchObject({
      outcome: "pending",
      error_code: "OPERATION_PENDING",
      data: {
        original_status: "cancelled",
        receipt_status: "unknown",
        replacement_status: "unknown",
        followup_status: "pending",
      },
    });
    expect(h.tracking()).toHaveLength(1);
    expect(h.tracking()[0]!.publicProjection).toMatchObject({
      creation: null,
      formalCaseAccepted: false,
      caseIntakeStatus: "not_created",
    });
    expect(result.error_message).toBe(
      "原訂單已取消。新訂單的建立結果待確認。已登記後續追蹤。",
    );
    const read = await h.call(String(result.data.followup_ref));
    expect(read.data).toMatchObject({
      status: "pending",
      followup_ref: result.data.followup_ref,
      message: result.data.message,
    });
    expect(h.create).not.toHaveBeenCalled();
    expect(h.cancel).toHaveBeenCalledOnce();
  });

  it("never announces a rolled-back opening and lets a callback repair it without another order", async () => {
    const h = await journey();
    h.caller.phone = "";
    const append = h.repo.appendApplicationEvent.bind(h.repo);
    const failed = vi
      .spyOn(h.repo, "appendApplicationEvent")
      .mockImplementation(async (event, tx) => {
        const saved = await append(event, tx);
        if (event.eventType === "rebook_followup_pending")
          throw new Error("follow-up rollback");
        return saved;
      });
    const result = await h.call();
    expect(result.data).toMatchObject({
      receipt_status: "failed",
      followup_status: "unknown",
    });
    expect(result.data.followup_ref).toBeUndefined();
    expect(result.error_message).toContain("是否已登記後續追蹤仍待確認");
    expect(h.tracking()).toEqual([]);
    failed.mockRestore();
    expect((await h.call(h.cancelOp)).data.followup_status).toBe("unknown");
    expect(h.tracking()).toEqual([]);
    const fixed = await h.call();
    expect(fixed.data.followup_status).toBe("pending");
    expect(h.tracking()).toHaveLength(1);
    expect(h.create).not.toHaveBeenCalled();
    expect(h.cancel).toHaveBeenCalledOnce();
  });

  it.each([
    "grant",
    "revoked",
    "lease",
    "version",
    "route",
    "owner",
    "scope",
    "seal",
    "event",
    "confirmation",
    "second answer",
  ])("denies recovery on %s mismatch", async (mode) => {
    const h = await journey();
    h.caller.phone = "";
    const result = await h.call();
    const ref = String(result.data.followup_ref);
    expect(ref).toMatch(/^rebook_followup_.+_opened$/);
    const overrides: Record<string, unknown> = {};
    if (mode === "grant") h.access.grantRef = "other-grant";
    if (mode === "revoked") h.access.active = false;
    if (mode === "lease") overrides.leaseEpoch = h.session.leaseEpoch - 1;
    if (mode === "version")
      overrides.sessionVersion = h.session.sessionVersion - 1;
    if (mode === "route")
      overrides.routeProfileVersion = h.session.routeProfileVersion + 1;
    if (mode === "owner") overrides.controlOwner = "human";
    if (mode === "scope") h.scope.version++;
    if (mode === "seal") h.proposals.get(h.newRef)!.payloadHash = "other";
    if (mode === "event") h.tracking()[0]!.publicProjection.brandId = "other";
    if (mode === "confirmation") h.slots.clear();
    if (mode === "second answer") {
      const proposal = h.proposals.get(h.newRef)!;
      for (const [key, slot] of h.slots)
        if (slot.proposal_id === proposal.proposalId) h.slots.delete(key);
    }
    const snapshot = structuredClone(h.events);
    for (const op of [ref, h.cancelOp, h.createOp]) {
      expect(await h.call(op, overrides)).toMatchObject({
        outcome: "rejected",
        error_code: "RESOURCE_NOT_ACCESSIBLE",
        data: {},
      });
    }
    expect(h.events).toEqual(snapshot);
    expect(h.cancel).toHaveBeenCalledOnce();
    expect(h.create).not.toHaveBeenCalled();
  });

  it("keeps an older turn from consuming a new answer or writing a tracking event", async () => {
    const h = await journey();
    expect(
      (
        await h.call(undefined, {
          sessionVersion: h.session.sessionVersion - 1,
        })
      ).error_code,
    ).toBe("OWNER_CHANGED");
    expect(h.tracking()).toEqual([]);
    expect(h.create).not.toHaveBeenCalled();
    expect((await h.call()).data.receipt_status).toBe("succeeded");
  });

  it("reads the same tracking receipt after proposal expiry and rejects an invented ref", async () => {
    const h = await journey();
    h.caller.phone = "";
    const result = await h.call();
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.advanceTimersByTime(190000);
      const ref = String(result.data.followup_ref);
      expect((await h.call(ref)).data).toMatchObject({
        followup_ref: ref,
        status: "pending",
        replacement_status: "failed",
      });
      expect((await h.call(ref + "x")).error_code).toBe(
        "RESOURCE_NOT_ACCESSIBLE",
      );
      expect(h.tracking()).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });
});
