import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import { afterEach, describe, expect, it, vi } from "vitest";
import { computePayloadHash } from "../../../apps/api/src/common/idempotency/canonical-json";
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
  sid: "session",
  callId: "call",
  brandId: "brand",
  scopeId: "scope",
};
const keys: RebookConfirmationKeys = {
  session,
  originalOrderId: "old",
  original: { intentId: "first", operationRef: "op-first" },
  cancellation: { intentId: "cancel", operationRef: "op_cancel_rebook_1" },
  replacement: { intentId: "next", operationRef: "op_new_rebook_1" },
  taskRef: "task_rebook_1",
  attemptRef: "rebook_1",
  leaseEpoch: 1,
  originalVersion: 1,
};

function prepare() {
  const payload = {
    qualificationScope: { resourceScopeId: session.scopeId, scopeVersion: 2 },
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
          expiresAt: "2026-12-12T01:00:00Z",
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
  return { plan, pair, armed };
}

// Use #3817's real one-shot client proxy and repository transaction manager.
// Never open a database. The domain port and the pool I/O are offline seams.
function fixture() {
  const { plan, pair, armed } = prepare();
  const query = vi.fn(async (sql: string) => ({ rows: [], command: sql }));
  const pool = {
    connect: vi.fn(async () => ({ query, release: vi.fn() })),
    query: vi.fn(async () => ({ rows: [structuredClone(armed)] })),
  };
  const h = createJourneyHarness({
    pool: pool as unknown as Pool,
    paymentRefund: {} as never,
  });
  afterEachCleanup.push(h.close);
  const ctx = h.makeCtx(session, randomUUID());
  const { answer } = pair.replacement;
  const context: Parameters<typeof observeReplacementFault>[3] = ctx;
  Object.assign(context.trustedContext, {
    confirmationUtterance: answer,
    providerCallId: answer.providerCallId,
    providerResponseId: answer.providerResponseId,
    sourceUtteranceRefs: [answer.sourceUtteranceRef],
  });
  const execute = vi.spyOn(h.ports, "executeToolCall");
  const arm = vi.spyOn(h, "failNextConfirmationWrite");
  const run = () => observeReplacementFault(h, plan, pair, context);
  return { h, context, plan, pair, armed, pool, query, execute, arm, run };
}

const afterEachCleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of afterEachCleanup.splice(0)) await close();
});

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
    expect(f.pool.query).toHaveBeenCalledTimes(1);
  });

  it("rejects even the exact error message if the write never ran", async () => {
    const f = fixture();
    const other = new Error("injected connection loss before write");
    f.execute.mockRejectedValue(other);
    await expect(f.run()).rejects.toBe(other);
    expect(f.pool.connect).not.toHaveBeenCalled();
  });
});
