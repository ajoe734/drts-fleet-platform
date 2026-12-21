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
    expect(success.data).toMatchObject(closed);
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
});
