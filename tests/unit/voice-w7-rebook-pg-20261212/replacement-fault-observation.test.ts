import { randomUUID } from "node:crypto";
import type {
  BookingQualification,
  BookingRequirements,
  NativeConfirmationUtterance,
  VoiceToolExecutionResult,
} from "@drts/contracts";
import type { Pool } from "pg";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { computePayloadHash } from "../../../apps/api/src/common/idempotency/canonical-json";
import { ServiceAreaService } from "../../../apps/api/src/modules/service-area/service-area.service";
import { syncRebookFollowupAfterCreation } from "../../../apps/api/src/modules/voice-booking/rebooking/followup-transaction";
import type { RebookRows } from "../../integration/voice-customer-service/w7-rebook/operation-readback";
import {
  bookingRef,
  context as trusted,
  fixture as followupFixture,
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
  assertRebookEvidenceSequence,
  readRebookReplacement,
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

const product = "taxi_reservation";
const createdOrder = "replacement";
const caller = "synthetic-caller";
const createdData = {
  effect: "create_booking",
  operation_ref: keys.replacement.operationRef,
  task_ref: keys.taskRef,
  receipt_status: "succeeded",
  booking_ref: createdOrder,
  status: "created",
};

function prepare(place: ReturnType<typeof createJourneyHarness>["place"]) {
  const pickup = place("start", 25.05, 121.54);
  const dropoff = place("end", 25.07, 121.54);
  const requestedAt = new Date(Date.now() + 3_600_000).toISOString();
  const qualificationScope = {
    resourceScopeId: session.scopeId,
    scopeVersion: 2,
  };
  const qualification: BookingQualification = {
    ...qualificationScope,
    pickup,
    dropoff,
    requestedAt,
    validUntil: pickup.validUntil,
    validatedAt: new Date().toISOString(),
    runtimeProfileCode: "ordinary_taxi",
    serviceProductCode: product,
    timingMode: "scheduled",
    timeZone: "Asia/Taipei",
    serviceArea: new ServiceAreaService().evaluate({
      serviceProductType: product,
      pickup: pickup.address,
      dropoff: dropoff.address,
      requestedAt,
    }),
  };
  const requirements: BookingRequirements = {
    passengerCount: 6,
    requiredCapabilities: ["wheelchair"],
    luggageCount: 0,
    luggageSize: "standard",
    bookerContact: { name: "booker", phone: caller },
    passengerContact: { name: "passenger", phone: "synthetic-passenger" },
    driverContactRole: "passenger",
    policyVersion: "policy",
    validationReference: randomUUID(),
  };
  const payload = {
    qualificationScope,
    timing: {
      mode: "scheduled",
      pickup_at: requestedAt,
      time_zone: qualification.timeZone,
    },
    passengerCount: requirements.passengerCount,
    requiredCapabilities: requirements.requiredCapabilities,
    rebook: {
      bookingRef: keys.originalOrderId,
      callId: session.callId,
      attemptRef: keys.attemptRef,
      originalVersion: keys.originalVersion,
      lease: keys.leaseEpoch,
      product,
      qualificationHash: computePayloadHash({
        ...qualification,
        callerPhone: caller,
        validatedAt: undefined,
        validUntil: undefined,
        serviceArea: { ...qualification.serviceArea, evaluatedAt: undefined },
        requirements: { ...requirements, validationReference: undefined },
      }),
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
  const plan = captureRebookEvidencePlan(keys, prepared, caller);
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
  const detail = {
    order_id: createdOrder,
    record_order_id: createdOrder,
    call_id: session.callId,
    voice_intent_id: keys.replacement.intentId,
    service_product_code: product,
    record_product: product,
    runtime_profile_code: qualification.runtimeProfileCode,
    record_profile: qualification.runtimeProfileCode,
    timing_mode: qualification.timingMode,
    record_timing: qualification.timingMode,
    record_session_id: session.sid,
    record_brand_id: session.brandId,
    record_scope_id: session.scopeId,
    qualification,
    requirements,
  };
  return { plan, pair, armed, prepared, expiresAt, detail };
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
    const order_id = original ? bookingRef : created ? createdOrder : null;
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
      service_product_code: original ? "taxi_realtime" : product,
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
  if (created)
    rows.events.push({
      voice_session_id,
      operation_ref: keys.replacement.operationRef,
      event_type: "create_booking_completed",
      public_projection: { ...createdData },
    });
  return rows;
}

// Only pool/repository I/O, qualification and order persistence are doubles.
// Leave the domain tool, confirmation, actual receipt INSERT, #3817 fault
// injector, and repository transaction/rollback intact. Never call h.open().
function fixture() {
  const before = operations();
  const after = operations();
  const query = vi.fn(async (sql: string) => ({ rows: [], command: sql }));
  const release = vi.fn();
  const pool = {
    connect: vi.fn(async () => ({ query, release })),
    query:
      vi.fn<() => Promise<{ rows: (RebookRows | RebookConfirmationRows)[] }>>(),
  };
  const h = createJourneyHarness({
    pool: pool as unknown as Pool,
    paymentRefund: {} as never,
  });
  onTestFinished(h.close);
  const { plan, pair, armed, prepared, expiresAt, detail } = prepare(h.place);
  const confirmationRows = structuredClone(armed);
  pool.query
    .mockResolvedValueOnce({ rows: [before] })
    .mockResolvedValueOnce({ rows: [armed] })
    .mockResolvedValueOnce({ rows: [after] })
    .mockResolvedValueOnce({ rows: [confirmationRows] });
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
    caller,
  );
  Object.assign(h.ports["booking"]!.drafts, {
    async qualifyResolved() {
      return {
        bookingQualification: detail.qualification,
        bookingRequirements: detail.requirements,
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
  const dispatch = h.ports.executeToolCall.bind(h.ports);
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
    dispatch,
    arm,
    run,
    before,
    after,
    views,
    record,
    confirmationRows,
    detail,
  };
}

// Only the first command is under test. Use #4118's real sync with its
// in-memory I/O and #4208's success reader over synthetic retry/replay rows.
async function sequence(inject: boolean) {
  const f = fixture();
  const db = followupFixture();
  const resourceVersions = { [bookingRef]: String(keys.originalVersion) };
  const preflight = {
    binding: { ...verified.binding, originalVersion: keys.originalVersion },
    cancellation: { ...verified.cancellation, resourceVersions },
    creation: { ...verified.creation, resourceVersions },
  };
  async function sync(executionRef: string) {
    const result = await syncRebookFollowupAfterCreation(
      db.repo,
      { ...trusted, executionRef },
      preflight,
    );
    return {
      executionRef,
      entry: "sync" as const,
      result: structuredClone(result),
      followups: structuredClone(db.events),
      rows: operations(!!db.receipts.creation),
      cancellation: db.receipts.cancellation,
      replacement: db.receipts.creation,
    };
  }
  db.receipts.creation = null;
  function nullOnly() {
    captureRebookCommand(f.plan, trusted);
    return {
      executionRef: trusted.executionRef,
      response: null,
      readback: null,
      expected: { state: "drafting" } as const,
      confirmationRows: f.confirmationRows,
    };
  }
  const fault = inject ? (await f.run()).rollback : nullOnly();
  const rollback = { ...(await sync(fault.executionRef)), ...fault };
  db.receipts.creation = {
    ...receipt("creation", "succeeded"),
    actionKey: [
      session.brandId,
      session.callId,
      keys.replacement.intentId,
      "create_owned_order",
    ].join(":"),
  };
  async function success(replay: boolean) {
    const context = { ...trusted, executionRef: randomUUID() };
    captureRebookCommand(f.plan, context);
    const response: VoiceToolExecutionResult = {
      tool: "respond_to_confirmation",
      outcome: "ok",
      correlation_ref: context.executionRef,
      data: {
        ...createdData,
        ...(replay ? { status: "succeeded", idempotent_replay: true } : {}),
      },
    };
    const pool = {
      connect: async () => ({
        query: vi
          .fn()
          .mockResolvedValueOnce({ rows: [] })
          .mockResolvedValueOnce({ rows: [operations(true)] })
          .mockResolvedValueOnce({ rows: [structuredClone(f.detail)] })
          .mockResolvedValueOnce({ rows: [] }),
        release: vi.fn(),
      }),
    } as unknown as Pool;
    const readback = await readRebookReplacement(
      pool,
      f.plan,
      context,
      response,
    );
    const confirmationRows = structuredClone(f.armed);
    Object.assign(confirmationRows.sessions[0]!, {
      confirmation_state: "consumed",
      active_confirmation_id: null,
    });
    confirmationRows.proposals[1]!.status = "consumed";
    const { answer, ticket } = f.pair.replacement;
    Object.assign(confirmationRows.confirmations[1]!, {
      state: "consumed",
      decision: "confirm",
      confirmed_at: "2026-12-12T00:01:00Z",
      source_utterance_refs: [answer.sourceUtteranceRef],
      answer,
    });
    const { confirmation_id, intent_id } = ticket;
    confirmationRows.orders.push({
      order_id: createdOrder,
      voice_intent_id: intent_id,
      customer_confirmation_id: confirmation_id,
    });
    confirmationRows.audits.push({
      order_id: createdOrder,
      command_id: "cmd-" + intent_id,
      intent_id,
      confirmation_id,
    });
    return {
      ...(await sync(context.executionRef)),
      response,
      readback,
      confirmationRows,
      expected: { state: "succeeded", orderId: createdOrder } as const,
    };
  }
  const retry = await success(false);
  const replay = await success(true);
  const steps = [rollback, retry, replay];
  const check = () =>
    assertReplacementFaultSequence(f.plan, f.pair, f.armed, steps);
  return { ...f, rollback, retry, replay, steps, check };
}

function secondAnswer(answer: NativeConfirmationUtterance) {
  return {
    ...answer,
    requestId: randomUUID(),
    providerItemId: "second-item",
    sourceUtteranceRef: `utt_${session.sid}_3`,
  };
}

describe("VA-B11 replacement receipt fault", () => {
  it("cannot infer receipt write rejection from null", async () => {
    const f = await sequence(false);
    expect(f.rollback.response).toBeNull();
    assertRebookEvidenceSequence(f.plan, f.pair, f.armed, f.steps);
    expect(f.arm).not.toHaveBeenCalled();
    expect(f.execute).not.toHaveBeenCalled();
    expect(f.check).toThrow("missing injected replacement fault");
  });

  it("accepts the observed fault followed by independent retry and replay evidence", async () => {
    const f = await sequence(true);
    f.check();
    expect(new Set(f.steps.map((step) => step.executionRef)).size).toBe(3);
    assertReplacementFaultSequence(
      f.plan,
      structuredClone(f.pair),
      f.armed,
      f.steps,
    );
    f.rollback.executionRef = f.retry.executionRef;
    expect(f.check).toThrow("wrong fault execution");
  });

  it("dispatches the captured answer when the caller replaces it during the initial reads", async () => {
    const f = fixture();
    const { answer } = f.pair.replacement;
    const pending = f.run();
    const other = secondAnswer(answer);
    Object.assign(f.context.trustedContext, {
      confirmationUtterance: other,
      sourceUtteranceRefs: [other.sourceUtteranceRef],
    });
    await pending;

    const writes = f.query.mock.calls.filter(([sql]) =>
      sql.includes("UPDATE voice.confirmation"),
    );
    expect(writes).toEqual([
      [
        expect.any(String),
        [
          answer.confirmationId,
          JSON.stringify([answer.sourceUtteranceRef]),
          expect.any(String),
        ],
      ],
    ]);
    const sent = f.execute.mock.calls[0]![1];
    expect(sent.trustedContext.confirmationUtterance).toEqual(answer);
    expect(sent.signal).toBe(f.context.signal);
  });

  it.each(["another source", "same source"])(
    "rejects a substituted answer on both retry and replay with %s",
    async (source) => {
      const f = await sequence(true);
      f.check();
      const { replacement } = f.pair;
      const answer = secondAnswer(replacement.answer);
      if (source === "same source")
        answer.sourceUtteranceRef = replacement.answer.sourceUtteranceRef;
      const pair = { ...f.pair, replacement: { ...replacement, answer } };
      for (const step of [f.retry, f.replay]) {
        Object.assign(step.confirmationRows.confirmations[1]!, {
          answer,
          source_utterance_refs: [answer.sourceUtteranceRef],
        });
      }
      assertRebookEvidenceSequence(f.plan, pair, f.armed, f.steps);
      expect(() =>
        assertReplacementFaultSequence(f.plan, pair, f.armed, f.steps),
      ).toThrow("changed fault answer");
    },
  );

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

  it("propagates a different error even after the intended rejection", async () => {
    const f = fixture();
    const other = new Error("injected connection loss before write");
    f.execute.mockImplementation(async (...args) => {
      await expect(f.dispatch(...args)).rejects.toThrow(other.message);
      throw other;
    });
    const connect = f.h.database.connect;
    await expect(f.run()).rejects.toBe(other);
    expect(f.h.database.connect).toBe(connect);
    expect(f.views).not.toHaveBeenCalled();
  });

  it("does not reinterpret a normal return after a swallowed SQL fault", async () => {
    const f = fixture();
    f.execute.mockImplementation(async (...args) => {
      await expect(f.dispatch(...args)).rejects.toThrow(
        "injected connection loss",
      );
      return {
        tool: "respond_to_confirmation",
        correlation_ref: trusted.executionRef,
        outcome: "ok",
        data: { ...createdData },
      };
    });
    await expect(f.run()).rejects.toThrow("returned without");
    expect(f.views).not.toHaveBeenCalled();
  });

  it("rejects a receipt write attributed to the original intent", async () => {
    const f = fixture();
    f.record.intentId = keys.original.intentId;
    await expect(f.run()).rejects.toThrow(
      "injected connection loss before write",
    );
    expect(f.views).not.toHaveBeenCalled();
  });

  it("does not accept an injection at another table", async () => {
    const f = fixture();
    f.arm.mockRestore();
    const arm = f.h.failNextConfirmationWrite;
    vi.spyOn(f.h, "failNextConfirmationWrite").mockImplementation(() =>
      arm("UPDATE voice.intent"),
    );
    await expect(f.run()).rejects.toThrow(
      "injected connection loss before write",
    );
    expect(f.views).not.toHaveBeenCalled();
  });

  it("requires an acknowledged rollback on the faulting client", async () => {
    const f = fixture();
    f.query.mockImplementation(async (sql) => {
      if (sql === "ROLLBACK") throw new Error("offline rollback failure");
      return { rows: [], command: sql };
    });
    await expect(f.run()).rejects.toThrow("did not roll back");
    expect(f.views).not.toHaveBeenCalled();
  });

  it("rejects a previously captured execution before arming", async () => {
    const f = fixture();
    captureRebookCommand(f.plan, f.context.trustedContext);
    await expect(f.run()).rejects.toThrow("repeated command execution");
    expect(f.arm).not.toHaveBeenCalled();
    expect(f.execute).not.toHaveBeenCalled();
  });

  it("runs at most once even for parallel calls and a fresh executionRef", async () => {
    const f = fixture();
    const first = f.run();
    await expect(f.run()).rejects.toThrow("repeated replacement fault");
    await first;
    f.context.trustedContext.executionRef = randomUUID();
    await expect(f.run()).rejects.toThrow("repeated replacement fault");
    expect(f.arm).toHaveBeenCalledOnce();
    expect(f.execute).toHaveBeenCalledOnce();
  });

  it("cannot dispatch twice by recapturing the same prepared proposal", async () => {
    const f = fixture();
    const duplicate = captureRebookEvidencePlan(
      keys,
      { ...f.record, status: "prepared" },
      caller,
    );
    await f.run();
    f.pool.query
      .mockResolvedValueOnce({ rows: [operations()] })
      .mockResolvedValueOnce({ rows: [structuredClone(f.armed)] })
      .mockResolvedValueOnce({ rows: [operations()] })
      .mockResolvedValueOnce({ rows: [structuredClone(f.armed)] });
    f.views
      .mockResolvedValueOnce(receipt("cancellation", "succeeded"))
      .mockResolvedValueOnce(null);
    await expect(
      observeReplacementFault(f.h, duplicate, f.pair, f.context),
    ).rejects.toThrow("repeated replacement fault");
    expect(f.execute).toHaveBeenCalledOnce();
  });

  it("rejects two writes even if the last throw is the injected loss", async () => {
    const f = fixture();
    f.execute.mockImplementation(async (tool, ctx) => {
      await expect(f.dispatch(tool, ctx)).rejects.toThrow(
        "injected connection loss",
      );
      f.h.failNextConfirmationWrite("INSERT INTO voice.command_receipt");
      return f.dispatch(tool, ctx);
    });
    await expect(f.run()).rejects.toThrow("repeated receipt write");
    expect(f.views).not.toHaveBeenCalled();
  });

  it("rejects a changed executionRef during the initial reads before arming", async () => {
    const f = fixture();
    const pending = f.run();
    f.context.trustedContext.executionRef = randomUUID();
    await expect(pending).rejects.toThrow("command execution");
    expect(f.arm).not.toHaveBeenCalled();
    expect(f.execute).not.toHaveBeenCalled();
  });

  it.each(["executionRef", "answer", "source"])(
    "prevents changing the %s on the actual port call",
    async (field) => {
      const f = fixture();
      f.execute.mockImplementation(async (tool, ctx) => {
        const sent = ctx.trustedContext;
        if (field === "executionRef") sent.executionRef = randomUUID();
        if (field === "answer")
          sent.confirmationUtterance!.requestId = randomUUID();
        if (field === "source") sent.sourceUtteranceRefs[0] = "other";
        return f.dispatch(tool, ctx);
      });
      await expect(f.run()).rejects.toThrow(TypeError);
      expect(f.execute).toHaveBeenCalledOnce();
      expect(f.pool.connect).not.toHaveBeenCalled();
      expect(f.views).not.toHaveBeenCalled();
    },
  );

  it.each(["lease", "scope", "session", "execution", "brand"])(
    "rejects a mismatched %s before arming",
    async (field) => {
      const f = fixture();
      const { trustedContext, verifiedCallScope } = f.context;
      switch (field) {
        case "lease":
          trustedContext.leaseEpoch++;
          break;
        case "scope":
          trustedContext.resourceScopeId = "other";
          break;
        case "session":
          trustedContext.voiceSessionId = "other";
          break;
        case "execution":
          trustedContext.executionRef += " ";
          break;
        case "brand":
          verifiedCallScope!.resourceScope.brandId = "other";
          break;
      }
      await expect(f.run()).rejects.toThrow();
      expect(f.arm).not.toHaveBeenCalled();
      expect(f.execute).not.toHaveBeenCalled();
    },
  );

  it("rejects the cancellation answer before dispatch", async () => {
    const f = fixture();
    f.context.trustedContext.confirmationUtterance = f.pair.cancellation.answer;
    await expect(f.run()).rejects.toThrow("replacement answer");
    expect(f.execute).not.toHaveBeenCalled();
  });

  it.each([
    "missing cancel",
    "bound draft",
    "residual order",
    "residual receipt",
    "lost original",
  ] as const)("rejects damaged post-rollback evidence: %s", async (issue) => {
    const f = fixture();
    const { intents, receipts, orders } = f.after;
    switch (issue) {
      case "missing cancel":
        intents[0]!.status = "drafting";
        break;
      case "bound draft":
        intents[2]!.bound_order_id = createdOrder;
        break;
      case "residual order":
        orders.push(operations(true).orders[1]!);
        break;
      case "residual receipt":
        receipts.push(operations(true).receipts[1]!);
        break;
      case "lost original":
        receipts[0]!.command_id = "changed";
        f.after.audits[0]!.command_id = "changed";
        break;
    }
    await expect(f.run()).rejects.toThrow("Rebook attempt 2");
    expect(f.execute).toHaveBeenCalledOnce();
  });

  it("rejects a replacement projection despite a clean draft in SQL", async () => {
    const f = fixture();
    f.views
      .mockReset()
      .mockResolvedValueOnce(receipt("cancellation", "succeeded"))
      .mockResolvedValueOnce(receipt("creation", "succeeded"));
    await expect(f.run()).rejects.toThrow("drafting replacement has a receipt");
  });

  it("requires a new operation snapshot after the tool settles", async () => {
    const f = fixture();
    f.pool.query
      .mockReset()
      .mockResolvedValueOnce({ rows: [f.before] })
      .mockResolvedValueOnce({ rows: [f.armed] })
      .mockResolvedValueOnce({ rows: [f.before] })
      .mockResolvedValueOnce({ rows: [f.confirmationRows] });
    await expect(f.run()).rejects.toThrow("reused snapshot");
  });

  it("rejects consuming the answer despite a rolled-back order", async () => {
    const f = fixture();
    f.confirmationRows.confirmations[1]!.state = "consumed";
    await expect(f.run()).rejects.toThrow("confirmation changed");
  });

  it("allows independent SQL row ordering after rollback", async () => {
    const f = fixture();
    f.confirmationRows.confirmations.reverse();
    f.confirmationRows.proposals.reverse();
    f.after.intents.reverse();
    await f.run();
  });

  it("rejects reused snapshots even when every value matches", async () => {
    const f = await sequence(true);
    f.rollback.rows = f.after;
    expect(f.check).toThrow("reused fault snapshot");
    f.rollback.rows = f.before;
    expect(f.check).toThrow("reused fault snapshot");
    f.rollback.rows = operations();
    f.rollback.confirmationRows = structuredClone(f.confirmationRows);
    expect(f.check).toThrow("wrong fault confirmation source");
  });

  it("keeps the captured confirmation immutable through sequence validation", async () => {
    const f = await sequence(true);
    f.confirmationRows.confirmations[1]!.state = "consumed";
    expect(f.check).toThrow("changed rollback confirmation");
  });

  it("does not record a fault when the independent checkout fails", async () => {
    const f = fixture();
    const lost = new Error("checkout lost");
    f.pool.query
      .mockReset()
      .mockResolvedValueOnce({ rows: [f.before] })
      .mockResolvedValueOnce({ rows: [f.armed] })
      .mockRejectedValueOnce(lost);
    await expect(f.run()).rejects.toBe(lost);
    expect(() =>
      assertReplacementFaultSequence(f.plan, f.pair, f.armed, []),
    ).toThrow("missing injected replacement fault");
  });

  it("binds the domain receipt failure to the same answer and reads after ROLLBACK", async () => {
    const f = fixture();
    const connect = f.h.database.connect;
    const { rollback, armed, rows, failure } = await f.run();
    expect(() => Object.assign(failure, { executionRef: "other" })).toThrow(
      TypeError,
    );
    expect(failure).toEqual({
      executionRef: trusted.executionRef,
      toolCall: f.execute.mock.calls[0]![0],
      write: "INSERT INTO voice.command_receipt",
      message: "injected connection loss before write",
    });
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
