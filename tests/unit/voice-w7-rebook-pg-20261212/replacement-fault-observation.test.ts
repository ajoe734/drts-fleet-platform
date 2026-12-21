import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { computePayloadHash } from "../../../apps/api/src/common/idempotency/canonical-json";
import type { RebookRows } from "../../integration/voice-customer-service/w7-rebook/operation-readback";
import {
  bookingRef,
  context as trusted,
  verified,
  receipt,
} from "../voice-w7-rebook-followup-transaction-20261212/fixture";
import { createJourneyHarness } from "../../integration/voice-customer-service/w7-journey-geo/postgres-harness";
import {
  captureRebookConfirmation,
  type RebookConfirmationKeys,
  type RebookConfirmationRows,
} from "../../integration/voice-customer-service/w7-rebook/confirmation-readback";
import {
  captureRebookCommand,
  captureRebookEvidencePlan,
} from "../../integration/voice-customer-service/w7-rebook/rebook-evidence-sequence";
import {
  assertReplacementFaultSequence,
  observeReplacementFault,
} from "../../integration/voice-customer-service/w7-rebook/replacement-fault-observation";

const session = {
  sid: trusted.voiceSessionId,
  callId: verified.binding.callId,
  brandId: "brand-1",
  scopeId: trusted.resourceScopeId,
};
const keys: RebookConfirmationKeys = {
  session,
  originalOrderId: bookingRef,
  original: { intentId: "first", operationRef: "op-first" },
  cancellation: verified.cancellation,
  replacement: verified.creation,
  taskRef: verified.creation.taskRef,
  attemptRef: verified.binding.attemptRef,
  leaseEpoch: trusted.leaseEpoch,
  originalVersion: 1,
};

function prepare() {
  const payload = {
    qualificationScope: { resourceScopeId: session.scopeId, scopeVersion: 2 },
    timing: { mode: "on_demand" },
    passengerCount: 6,
    requiredCapabilities: ["wheelchair"],
    rebook: {
      bookingRef: keys.originalOrderId,
      callId: session.callId,
      attemptRef: keys.attemptRef,
      originalVersion: keys.originalVersion,
      lease: keys.leaseEpoch,
      product: "taxi_reservation",
      qualificationHash: "qualified",
    },
  };
  const prepared = {
    ...keys.replacement,
    proposalId: randomUUID(),
    voiceSessionId: session.sid,
    taskRef: keys.taskRef,
    effect: "create_booking",
    status: "prepared",
    resourceRefs: [keys.originalOrderId],
    policyVersion: "policy",
    payload,
    payloadHash: computePayloadHash(payload),
  };
  const plan = captureRebookEvidencePlan(keys, prepared, "synthetic-caller");
  const expiresAt = new Date(Date.now() + 60_000).toISOString();
  function capture(role: "cancellation" | "replacement") {
    const cancel = role === "cancellation";
    const effect = cancel ? "cancel_booking" : "create_booking";
    const confirmationId = randomUUID();
    return captureRebookConfirmation(
      keys,
      role,
      {
        proposal: {
          ...prepared,
          ...keys[role],
          proposalId: cancel ? randomUUID() : prepared.proposalId,
          proposalRef: `prop_${cancel ? "cancel" : "new"}_${keys.attemptRef}`,
          effect,
          confirmationPurpose: effect,
          proposalVersion: 1,
          readbackVersion: "v1",
          authoritativeReadback: role,
          status: "awaiting_confirmation",
          expiresAt,
        },
        confirmationId,
        readbackPlaybackId: randomUUID(),
      },
      {
        confirmationId,
        callerLegId: session.sid,
        requestId: randomUUID(),
        providerCallId: role,
        providerResponseId: role,
        providerItemId: role,
        sourceUtteranceRef: `utt_${session.sid}_${cancel ? 1 : 2}`,
        echoFiltered: true,
        startedAfterPlaybackSeq: cancel ? 5 : 10,
        playbackGeneration: 1,
      },
    );
  }
  const cancellation = capture("cancellation");
  const replacement = capture("replacement");
  const pair = { cancellation, replacement };
  const armed: RebookConfirmationRows = {
    sessions: [
      {
        voice_session_id: session.sid,
        call_id: session.callId,
        lease_epoch: keys.leaseEpoch,
        confirmation_state: "awaiting_answer",
        active_confirmation_id: replacement.ticket.confirmation_id,
      },
    ],
    proposals: [
      { ...cancellation.proposal, status: "consumed" },
      { ...replacement.proposal, status: "awaiting_confirmation" },
    ],
    confirmations: [
      {
        ...cancellation.ticket,
        state: "consumed",
        decision: "confirm",
        confirmed_at: "2026-12-12T00:00:00Z",
        source_utterance_refs: [cancellation.answer.sourceUtteranceRef],
        answer: cancellation.answer,
      },
      {
        ...replacement.ticket,
        state: "awaiting_answer",
        decision: null,
        confirmed_at: null,
        source_utterance_refs: [],
        answer: null,
      },
    ],
    orders: [],
    audits: [],
  };
  return { plan, pair, armed, prepared, expiresAt };
}

// Independent pool results, never SQL writes or final state seeded in PG.
function operations(created = false): RebookRows {
  const { sid: voice_session_id, callId: call_id, brandId: brand_id } = session;
  const rows: RebookRows = {
    sessions: [{ voice_session_id, call_id, brand_id }],
    intents: [
      {
        voice_session_id,
        intent_id: keys.cancellation.intentId,
        operation_ref: keys.cancellation.operationRef,
        action: "cancel_booking",
        effect: "cancel_booking",
        status: "committed",
        target_resource_type: "order",
        target_resource_ref: bookingRef,
        bound_order_id: bookingRef,
      },
    ],
    orders: [],
    audits: [],
    receipts: [],
    links: [],
    events: [],
  };
  for (const op of [keys.original, keys.replacement]) {
    const original = op === keys.original;
    const { intentId: intent_id, operationRef: operation_ref } = op;
    const order_id = original ? bookingRef : created ? "replacement" : null;
    const action = "create_owned_order";
    rows.intents.push({
      voice_session_id,
      intent_id,
      operation_ref,
      action,
      effect: "create_booking",
      status: order_id ? "committed" : "drafting",
      bound_order_id: order_id,
      target_resource_ref: order_id,
      target_resource_type: null,
    });
    if (!order_id) continue;
    const status = original ? "cancelled" : "created";
    const command_id = "cmd-" + intent_id;
    rows.orders.push({
      order_id,
      call_id,
      voice_intent_id: intent_id,
      status,
      record_status: status,
      record_order_id: order_id,
      record_voice_session_id: voice_session_id,
      aggregate_version: original ? 2 : 1,
      service_product_code: original ? "taxi_realtime" : "taxi_reservation",
    });
    rows.receipts.push({
      command_id,
      order_id,
      call_id,
      brand_id,
      intent_id,
      action,
      status: "succeeded",
      error_code: null,
      result_version: 1,
    });
    rows.links.push({
      voice_session_id,
      call_id,
      intent_id,
      link_id: "link-" + intent_id,
      resource_type: "order",
      resource_ref: order_id,
      ownership_source: "receipt_bound",
    });
    rows.audits.push({
      command_id,
      order_id,
      call_id,
      intent_id,
      operation_ref,
    });
  }
  return rows;
}

// Only pool/repository I/O, qualification and order persistence are doubles.
// Leave the domain tool, confirmation, actual receipt INSERT, #3817 fault
// injector, and repository transaction/rollback intact. Never call h.open().
function fixture() {
  const { plan, pair, armed, prepared, expiresAt } = prepare();
  const before = operations();
  const after = operations();
  const confirmationRows = structuredClone(armed);
  const query = vi.fn(async (sql: string) => ({ rows: [], command: sql }));
  const release = vi.fn();
  const pool = {
    connect: vi.fn(async () => ({ query, release })),
    query: vi
      .fn<() => Promise<{ rows: (RebookRows | RebookConfirmationRows)[] }>>()
      .mockResolvedValueOnce({ rows: [before] })
      .mockResolvedValueOnce({ rows: [armed] })
      .mockResolvedValueOnce({ rows: [after] })
      .mockResolvedValueOnce({ rows: [confirmationRows] }),
  };
  const h = createJourneyHarness({
    pool: pool as unknown as Pool,
    paymentRefund: {} as never,
  });
  onTestFinished(h.close);
  const { answer, proposal } = pair.replacement;
  const context: Parameters<typeof observeReplacementFault>[3] = h.makeCtx(
    session,
    trusted.executionRef,
  );
  Object.assign(context.claims, {
    leaseEpoch: trusted.leaseEpoch,
    routeProfileVersion: trusted.routeProfileVersion,
  });
  Object.assign(context.trustedContext, trusted, {
    confirmationUtterance: answer,
    providerCallId: answer.providerCallId,
    providerResponseId: answer.providerResponseId,
    sourceUtteranceRefs: [answer.sourceUtteranceRef],
  });
  const record = {
    ...prepared,
    proposalRef: proposal.proposal_ref,
    status: "awaiting_confirmation",
    confirmationPurpose: "create_booking",
    locationEvidenceRefs: ["pickup", "dropoff"],
    expiresAt,
  };
  Object.assign(h.repository, {
    async findSessionById() {
      return {
        ...trusted,
        callId: session.callId,
        inputEpoch: 0,
        dialogState: "confirming",
      };
    },
    async findProposalByRef(ref: string) {
      return ref === record.proposalRef ? record : null;
    },
    async findActiveSessionConfirmation() {
      return {
        ...record,
        confirmationId: answer.confirmationId,
        state: "awaiting_answer",
        armedAfterPlaybackSeq: answer.startedAfterPlaybackSeq,
        playbackGeneration: answer.playbackGeneration,
        evidence: { armedAtInputEpoch: 0 },
      };
    },
    async findResolvedLocationByRef() {
      return h.place("stop", 25, 121);
    },
    async upsertCallResourceLink() {},
  });
  vi.spyOn(h.sessionRepository, "findAssertedCallerPhone").mockResolvedValue(
    "synthetic-caller",
  );
  const place = h.place("stop", 25, 121);
  Object.assign(h.ports["booking"]!.drafts, {
    async qualifyResolved() {
      return {
        bookingQualification: { pickup: place, dropoff: place },
        bookingRequirements: { luggageCount: 0 },
      };
    },
  });
  vi.spyOn(h.service, "createVoiceOrder").mockImplementation(
    async (order) => order,
  );
  const views = vi
    .spyOn(h.repository, "findOperationReceiptByExecutionRef")
    .mockResolvedValueOnce(receipt("cancellation", "succeeded"))
    .mockResolvedValueOnce(null);
  const execute = vi.spyOn(h.ports, "executeToolCall");
  const arm = vi.spyOn(h, "failNextConfirmationWrite");
  const run = () => observeReplacementFault(h, plan, pair, context);
  return {
    h,
    context,
    plan,
    pair,
    armed,
    pool,
    query,
    release,
    execute,
    arm,
    run,
    before,
    after,
    views,
    record,
    confirmationRows,
  };
}

describe("VA-B11 replacement receipt fault", () => {
  it("rejects a captured execution with no injected command", () => {
    const f = fixture();
    captureRebookCommand(f.plan, f.context.trustedContext);
    expect(() =>
      assertReplacementFaultSequence(f.plan, f.pair, f.armed, []),
    ).toThrow("missing injected replacement fault");
    expect(f.execute).not.toHaveBeenCalled();
  });

  it("rejects a returned refusal and never arms twice on one plan", async () => {
    const f = fixture();
    f.execute.mockResolvedValue({
      tool: "respond_to_confirmation",
      outcome: "rejected",
      correlation_ref: f.context.trustedContext.executionRef,
      data: {},
    });
    await expect(f.run()).rejects.toThrow("returned without");
    await expect(f.run()).rejects.toThrow("repeated replacement fault");
    expect(f.arm).toHaveBeenCalledExactlyOnceWith(
      "INSERT INTO voice.command_receipt",
    );
    expect(f.execute).toHaveBeenCalledTimes(1);
    expect(f.pool.query).toHaveBeenCalledTimes(2);
  });

  it("rejects even the exact error message if the write never ran", async () => {
    const f = fixture();
    const other = new Error("injected connection loss before write");
    f.execute.mockRejectedValue(other);
    await expect(f.run()).rejects.toBe(other);
    expect(f.pool.connect).not.toHaveBeenCalled();
  });

  it("binds the domain receipt failure to the same answer and reads after ROLLBACK", async () => {
    const f = fixture();
    const connect = f.h.database.connect;
    const { rollback, armed, rows } = await f.run();
    expect(f.h.database.connect).toBe(connect);
    expect(f.arm).toHaveBeenCalledExactlyOnceWith(
      "INSERT INTO voice.command_receipt",
    );
    expect(f.execute).toHaveBeenCalledExactlyOnceWith(
      {
        name: "respond_to_confirmation",
        args: { proposal_ref: f.record.proposalRef, decision: "confirm" },
      },
      f.context,
    );
    expect(f.arm).toHaveBeenCalledBefore(f.execute);
    expect(f.query).toHaveBeenLastCalledWith("ROLLBACK", undefined);
    expect(f.release).toHaveBeenCalledOnce();
    expect(f.pool.query).toHaveBeenCalledTimes(4);
    const reads = f.pool.query.mock.invocationCallOrder;
    expect(reads[1]).toBeLessThan(f.execute.mock.invocationCallOrder[0]!);
    expect(reads[2]).toBeGreaterThan(f.release.mock.invocationCallOrder[0]!);
    expect(f.views.mock.calls).toEqual([
      [session.sid, keys.cancellation.operationRef],
      [session.sid, keys.replacement.operationRef],
    ]);
    expect(armed).toBe(f.armed);
    expect(rows).toBe(f.after);
    expect(rollback.confirmationRows).toBe(f.confirmationRows);
    expect(rollback).toMatchObject({
      executionRef: trusted.executionRef,
      expected: { state: "drafting" },
      cancellation: { state: "succeeded", resourceRef: bookingRef },
      replacement: null,
      response: null,
      readback: null,
    });
    expect(() =>
      captureRebookCommand(f.plan, f.context.trustedContext),
    ).toThrow("repeated command execution");
  });
});
