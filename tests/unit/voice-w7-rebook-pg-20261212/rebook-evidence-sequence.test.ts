import { randomUUID } from "node:crypto";
import type {
  BookingQualification,
  BookingRequirements,
  VoiceResolvedLocation,
  VoiceToolExecutionResult,
} from "@drts/contracts";
import type { Pool } from "pg";
import { describe, expect, it, vi } from "vitest";
import { computePayloadHash } from "../../../apps/api/src/common/idempotency/canonical-json";
import { ServiceAreaService } from "../../../apps/api/src/modules/service-area/service-area.service";
import {
  readRebookFollowupOnReconnect,
  syncRebookFollowupAfterCreation,
} from "../../../apps/api/src/modules/voice-booking/rebooking/followup-transaction";
import {
  assertRebookConfirmationSequence,
  captureRebookConfirmation,
  type RebookConfirmationKeys,
  type RebookConfirmationRows,
} from "../../integration/voice-customer-service/w7-rebook/confirmation-readback";
import {
  assertRebookFollowupSequence,
  type RebookFollowupObservation,
} from "../../integration/voice-customer-service/w7-rebook/followup-readback";
import { observeTracking } from "../../integration/voice-customer-service/w7-rebook/hosted-rebook";
import type { RebookRows } from "../../integration/voice-customer-service/w7-rebook/operation-readback";
import {
  assertReplacementRequirements,
  type ReplacementObservation,
} from "../../integration/voice-customer-service/w7-rebook/replacement-requirements";
import {
  assertRebookEvidenceSequence,
  captureRebookCommand,
  captureRebookEvidencePlan,
  readRebookReplacement,
  type RebookEvidenceObservation,
} from "../../integration/voice-customer-service/w7-rebook/rebook-evidence-sequence";
import {
  bookingRef,
  context,
  fixture,
  receipt,
  verified,
} from "../voice-w7-rebook-followup-transaction-20261212/fixture";

const at = "2026-12-12T01:00:00.000Z";
const expiresAt = "2026-12-12T01:02:00.000Z";
const caller = "synthetic-caller";
const product = "taxi_reservation";
const created = "replacement";
type State = RebookFollowupObservation["expected"]["state"];

function location(name: string, lat: number): VoiceResolvedLocation {
  return {
    rawText: name,
    selectedCandidateId: name,
    entranceId: null,
    resolutionVersion: "1",
    validUntil: expiresAt,
    address: {
      address: name,
      lat,
      lng: 121.54,
      coordinateSource: "provider_candidate",
      geocodeConfidence: "exact",
      resolvedAt: at,
    },
  };
}

// Offline qualification and SQL projections only. These do not exercise
// dispatch, vehicle availability or a PostgreSQL transaction.
function prepare(keys: RebookConfirmationKeys) {
  const pickup = location("start", 25.05);
  const dropoff = location("end", 25.07);
  const requestedAt = "2026-12-12T03:00:00.000Z";
  const qualificationScope = {
    resourceScopeId: context.resourceScopeId,
    scopeVersion: 2,
  };
  const qualification: BookingQualification = {
    ...qualificationScope,
    pickup,
    dropoff,
    requestedAt,
    validUntil: expiresAt,
    validatedAt: at,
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
    luggageCount: 1,
    luggageSize: "standard",
    bookerContact: { name: "booker", phone: caller },
    passengerContact: { name: "passenger", phone: "synthetic-passenger" },
    driverContactRole: "passenger",
    policyVersion: "voice-v1:2:policy:product",
    validationReference: randomUUID(),
  };
  const payload = {
    qualificationScope,
    passengerCount: requirements.passengerCount,
    requiredCapabilities: requirements.requiredCapabilities,
    rebook: {
      bookingRef,
      product,
      callId: keys.session.callId,
      attemptRef: keys.attemptRef,
      originalVersion: keys.originalVersion,
      lease: keys.leaseEpoch,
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
  const proposal = {
    ...keys.replacement,
    proposalId: randomUUID(),
    voiceSessionId: keys.session.sid,
    taskRef: keys.taskRef,
    effect: "create_booking",
    status: "prepared",
    resourceRefs: [bookingRef],
    policyVersion: requirements.policyVersion,
    payload,
    payloadHash: computePayloadHash(payload),
  };
  const detail: ReplacementObservation["detail"] = {
    order_id: created,
    record_order_id: created,
    call_id: keys.session.callId,
    voice_intent_id: keys.replacement.intentId,
    service_product_code: product,
    record_product: product,
    runtime_profile_code: qualification.runtimeProfileCode,
    record_profile: qualification.runtimeProfileCode,
    timing_mode: qualification.timingMode,
    record_timing: qualification.timingMode,
    record_session_id: keys.session.sid,
    record_brand_id: keys.session.brandId,
    record_scope_id: qualification.resourceScopeId,
    qualification,
    requirements,
  };
  return { proposal, detail };
}

function confirmations(
  keys: RebookConfirmationKeys,
  prepared: ReturnType<typeof prepare>["proposal"],
) {
  const { sid, callId } = keys.session;
  function capture(role: "cancellation" | "replacement") {
    const cancel = role === "cancellation";
    const effect = cancel ? "cancel_booking" : "create_booking";
    const confirmationId = randomUUID();
    return captureRebookConfirmation(
      keys,
      role,
      {
        proposal: {
          ...keys[role],
          voiceSessionId: sid,
          taskRef: keys.taskRef,
          proposalId: cancel ? randomUUID() : prepared.proposalId,
          proposalRef: `prop_${cancel ? "cancel" : "new"}_${keys.attemptRef}`,
          effect,
          confirmationPurpose: effect,
          proposalVersion: 1,
          payloadHash: cancel ? "cancel-hash" : prepared.payloadHash,
          readbackVersion: "rebook-v3",
          authoritativeReadback: role,
          status: "awaiting_confirmation",
          expiresAt,
        },
        confirmationId,
        readbackPlaybackId: randomUUID(),
      },
      {
        confirmationId,
        callerLegId: sid,
        requestId: randomUUID(),
        providerCallId: role,
        providerResponseId: role,
        providerItemId: role,
        sourceUtteranceRef: `utt_${sid}_${cancel ? 1 : 2}`,
        echoFiltered: true,
        startedAfterPlaybackSeq: cancel ? 23 : 55,
        playbackGeneration: 2,
      },
    );
  }
  const pair = {
    cancellation: capture("cancellation"),
    replacement: capture("replacement"),
  };
  function snapshot(state: State): RebookConfirmationRows {
    const pending = state === "drafting";
    const confirmation_id = pair.replacement.ticket.confirmation_id;
    const intent_id = keys.replacement.intentId;
    const rows: RebookConfirmationRows = {
      sessions: [
        {
          voice_session_id: sid,
          call_id: callId,
          lease_epoch: keys.leaseEpoch,
          confirmation_state: pending ? "awaiting_answer" : "consumed",
          active_confirmation_id: pending ? confirmation_id : null,
        },
      ],
      proposals: [],
      confirmations: [],
      orders: [],
      audits: [],
    };
    for (const step of Object.values(pair)) {
      const consumed = step === pair.cancellation || !pending;
      rows.proposals.push({
        ...step.proposal,
        status: consumed ? "consumed" : "awaiting_confirmation",
      });
      rows.confirmations.push({
        ...step.ticket,
        state: consumed ? "consumed" : "awaiting_answer",
        decision: consumed ? "confirm" : null,
        confirmed_at: consumed ? at : null,
        source_utterance_refs: consumed ? [step.answer.sourceUtteranceRef] : [],
        answer: consumed ? { ...step.answer } : null,
      });
    }
    if (state === "succeeded") {
      rows.orders.push({
        order_id: created,
        voice_intent_id: intent_id,
        customer_confirmation_id: confirmation_id,
      });
      rows.audits.push({
        order_id: created,
        command_id: "command-new",
        intent_id,
        confirmation_id,
      });
    }
    return rows;
  }
  return { pair, armed: snapshot("drafting"), snapshot };
}

function operations(keys: RebookConfirmationKeys, state: State): RebookRows {
  const {
    sid: voice_session_id,
    callId: call_id,
    brandId: brand_id,
  } = keys.session;
  const session = { voice_session_id, call_id };
  const rows: RebookRows = {
    sessions: [{ ...session, brand_id }],
    orders: [],
    links: [],
    receipts: [],
    audits: [],
    events: [],
    intents: [
      {
        voice_session_id,
        intent_id: keys.cancellation.intentId,
        operation_ref: keys.cancellation.operationRef,
        action: "cancel_booking",
        effect: "cancel_booking",
        status: "committed",
        bound_order_id: bookingRef,
        target_resource_type: "order",
        target_resource_ref: bookingRef,
      },
    ],
  };
  const effect = "create_booking";
  const action = "create_owned_order";
  for (const op of [keys.original, keys.replacement]) {
    const original = op === keys.original;
    const { intentId: intent_id, operationRef: operation_ref } = op;
    const order_id = original
      ? bookingRef
      : state === "succeeded"
        ? created
        : null;
    rows.intents.push({
      voice_session_id,
      intent_id,
      operation_ref,
      action,
      effect,
      status: order_id ? "committed" : state,
      bound_order_id: order_id,
      target_resource_type: null,
      target_resource_ref: order_id,
    });
    if (!order_id) continue;
    const status = original ? "cancelled" : "created";
    const command_id = original ? "command-old" : "command-new";
    rows.orders.push({
      order_id,
      call_id,
      voice_intent_id: intent_id,
      status,
      record_order_id: order_id,
      record_status: status,
      record_voice_session_id: voice_session_id,
      aggregate_version: original ? 2 : 1,
      service_product_code: original ? "taxi_realtime" : product,
    });
    rows.receipts.push({
      command_id,
      brand_id,
      call_id,
      intent_id,
      action,
      status: "succeeded",
      order_id,
      error_code: null,
      result_version: 1,
    });
    rows.links.push({
      ...session,
      link_id: `link-${order_id}`,
      intent_id,
      resource_type: "order",
      resource_ref: order_id,
      ownership_source: "receipt_bound",
    });
    rows.audits.push({
      command_id,
      order_id,
      intent_id,
      operation_ref,
      call_id,
    });
  }
  if (state !== "drafting") {
    const operation_ref = keys.replacement.operationRef;
    rows.events.push({
      voice_session_id,
      operation_ref,
      event_type:
        state === "failed"
          ? "create_booking_failed"
          : "create_booking_completed",
      public_projection: {
        effect,
        operation_ref,
        receipt_status: state,
        ...(state === "failed"
          ? {
              error_code: "ORDER_VERSION_CHANGED",
              original_booking_ref: bookingRef,
              original_status: "cancelled",
              cancellation_operation_ref: keys.cancellation.operationRef,
            }
          : {
              booking_ref: created,
              status: "created",
              task_ref: keys.taskRef,
            }),
      },
    });
  }
  return rows;
}

// Stub only the independent checkout. #4197 performs the snapshot read and
// classification, including selecting the replacement by order and intent.
function replacementPool(
  keys: RebookConfirmationKeys,
  detail: ReplacementObservation["detail"],
) {
  const connect = vi.fn(async () => ({
    async query(sql: string, params?: unknown[]) {
      if (sql.startsWith("BEGIN") || sql === "COMMIT") return { rows: [] };
      if (sql.includes("WITH sessions AS"))
        return { rows: [operations(keys, "succeeded")] };
      if (sql.includes("FROM ops.phase1_owned_orders")) {
        expect(params).toEqual([created, keys.replacement.intentId]);
        return { rows: [structuredClone(detail)] };
      }
      throw new Error("unexpected readback query");
    },
    release: vi.fn(),
  }));
  return { connect } as unknown as Pick<Pool, "connect">;
}

// Use the transaction tests' in-memory repository I/O for the actual #4118
// follow-up writer, reconnect reader and passenger response. Vary the task
// and operation on the same call, deliberately retaining the same order IDs.
function journey(taskRef = "task_rebook_1", attemptRef = "rebook_1") {
  const db = fixture();
  const keys: RebookConfirmationKeys = {
    session: {
      sid: context.voiceSessionId,
      callId: verified.binding.callId,
      brandId: "brand-1",
    },
    original: { intentId: "original", operationRef: "op-original" },
    originalOrderId: bookingRef,
    originalVersion: 1,
    cancellation: {
      intentId: `cancel-${attemptRef}`,
      operationRef: `op_cancel_${attemptRef}`,
    },
    replacement: {
      intentId: `create-${attemptRef}`,
      operationRef: `op_new_${attemptRef}`,
    },
    taskRef,
    attemptRef,
    leaseEpoch: context.leaseEpoch,
  };
  const { proposal, detail } = prepare(keys);
  const plan = captureRebookEvidencePlan(keys, proposal, caller);
  const pool = replacementPool(keys, detail);
  const { pair, armed, snapshot } = confirmations(keys, proposal);
  const versions = { [bookingRef]: String(keys.originalVersion) };
  const preflight = {
    binding: {
      ...verified.binding,
      attemptRef,
      originalVersion: keys.originalVersion,
    },
    cancellation: {
      ...verified.cancellation,
      ...keys.cancellation,
      taskRef,
      resourceVersions: versions,
    },
    creation: {
      ...verified.creation,
      ...keys.replacement,
      taskRef,
      resourceVersions: versions,
    },
  };
  async function observe(
    state: State,
    entry: RebookFollowupObservation["entry"],
    trusted: typeof context,
  ): Promise<RebookFollowupObservation> {
    const { executionRef } = trusted;
    const rows = operations(keys, state);
    const cancellation = {
      ...receipt("cancellation", "succeeded"),
      taskRef,
      operationRef: keys.cancellation.operationRef,
      actionKey: keys.cancellation.operationRef,
    };
    const replacement =
      state === "drafting"
        ? null
        : {
            ...receipt("creation", state),
            taskRef,
            operationRef: keys.replacement.operationRef,
            actionKey:
              state === "succeeded"
                ? `brand-1:call-1:${keys.replacement.intentId}:create_owned_order`
                : keys.replacement.operationRef,
          };
    Object.assign(db.repo, {
      async findIntentByOperationRef(_: string, ref: string) {
        const intent = rows.intents.find((i) => i.operation_ref === ref)!;
        return {
          ...(ref === keys.cancellation.operationRef
            ? preflight.cancellation
            : preflight.creation),
          action: intent.action,
          status: intent.status,
          boundOrderId: intent.bound_order_id,
          targetResourceType: intent.target_resource_type,
          targetResourceRef: intent.target_resource_ref,
        };
      },
      async findOperationReceiptByExecutionRef(_: string, ref: string) {
        return ref === keys.cancellation.operationRef
          ? cancellation
          : replacement;
      },
    });
    if (entry === "lost_ack")
      db.hooks.afterCommit.mockRejectedValueOnce(
        new Error("lost acknowledgement"),
      );
    const run =
      entry === "read"
        ? readRebookFollowupOnReconnect
        : syncRebookFollowupAfterCreation;
    const result = await run(db.repo, trusted, preflight);
    if (result.progress.kind === "undetermined")
      throw new Error(result.progress.reason);
    return {
      rows,
      cancellation,
      replacement,
      entry,
      executionRef,
      result: structuredClone(result),
      followups: structuredClone(db.events),
      expected:
        state === "succeeded"
          ? { state, orderId: created }
          : state === "failed"
            ? {
                state,
                source: "application_event",
                errorCode: "ORDER_VERSION_CHANGED",
              }
            : { state },
    };
  }
  async function issueCommand(
    state: State,
    entry: "sync" | "lost_ack" = "sync",
    replay = false,
  ) {
    const trusted = { ...context, executionRef: randomUUID() };
    captureRebookCommand(plan, trusted);
    const observation = await observe(state, entry, trusted);
    const response: VoiceToolExecutionResult | null =
      state === "drafting"
        ? null
        : {
            tool: "respond_to_confirmation",
            correlation_ref: trusted.executionRef,
            ...(state === "failed"
              ? {
                  outcome: "rejected",
                  error_code: "ORDER_VERSION_CHANGED",
                  data: {
                    effect: "create_booking",
                    operation_ref: keys.replacement.operationRef,
                    receipt_status: "failed",
                    replacement_operation_ref: keys.replacement.operationRef,
                    replacement_status: "failed",
                    followup_ref:
                      observation.result.progress.pendingEvent?.eventRef,
                    followup_status: "pending",
                    message: observation.result.response.message,
                    error_code: "ORDER_VERSION_CHANGED",
                    original_booking_ref: bookingRef,
                    original_status: "cancelled",
                    cancellation_operation_ref: keys.cancellation.operationRef,
                  },
                }
              : {
                  outcome: "ok",
                  data: {
                    effect: "create_booking",
                    task_ref: taskRef,
                    operation_ref: keys.replacement.operationRef,
                    receipt_status: "succeeded",
                    booking_ref: created,
                    ...(replay
                      ? { status: "succeeded", idempotent_replay: true }
                      : { status: "created" }),
                  },
                }),
          };
    return {
      ...observation,
      entry,
      confirmationRows: snapshot(state),
      response,
      trusted,
    };
  }
  async function collect({
    trusted,
    ...step
  }: Awaited<ReturnType<typeof issueCommand>>) {
    return {
      ...step,
      readback:
        step.response?.outcome === "ok"
          ? await readRebookReplacement(pool, plan, trusted, step.response)
          : null,
    } satisfies RebookEvidenceObservation;
  }
  async function command(...args: Parameters<typeof issueCommand>) {
    return collect(await issueCommand(...args));
  }
  async function read(state: State) {
    const trusted = { ...context, executionRef: randomUUID() };
    return {
      ...(await observe(state, "read", trusted)),
      entry: "read" as const,
      reconnectRows: snapshot(state),
    };
  }
  function check(steps: readonly RebookEvidenceObservation[]) {
    assertRebookEvidenceSequence(plan, pair, armed, steps);
  }
  return {
    keys,
    proposal,
    plan,
    pair,
    armed,
    pool,
    detail,
    issueCommand,
    collect,
    command,
    read,
    check,
  };
}

async function sequence(task?: string, attempt?: string) {
  const f = journey(task, attempt);
  const rollback = await f.command("drafting");
  const retry = await f.command("succeeded");
  const replay = await f.command("succeeded", "sync", true);
  return { ...f, rollback, retry, replay, steps: [rollback, retry, replay] };
}

type Sequence = Awaited<ReturnType<typeof sequence>>;

function separate(confirmation: Sequence, tracking: Sequence, order: Sequence) {
  assertRebookConfirmationSequence(
    confirmation.keys,
    confirmation.pair,
    confirmation.armed,
    confirmation.steps,
  );
  assertRebookFollowupSequence(tracking.keys, tracking.steps);
  assertReplacementRequirements(
    order.plan,
    [order.retry, order.replay].map((step) => ({
      ...step,
      detail: step.readback!.detail,
    })),
  );
}

describe("VA-B11 chronological rebook evidence", () => {
  it.each(["confirmation", "tracking", "replacement"])(
    "rejects a foreign %s sequence accepted by separate assertions",
    async (group) => {
      const a = await sequence();
      const b = await sequence("task_rebook_2", "rebook_2");
      separate(a, a, a);
      separate(b, b, b);
      expect(() =>
        separate(
          group === "confirmation" ? b : a,
          group === "tracking" ? b : a,
          group === "replacement" ? b : a,
        ),
      ).not.toThrow();
      a.check(a.steps);
      b.check(b.steps);
      const mixed = a.steps.map((step, index) => {
        const other = b.steps[index]!;
        if (group === "confirmation")
          return { ...step, confirmationRows: other.confirmationRows };
        if (group === "tracking")
          return { ...step, followups: other.followups, result: other.result };
        return { ...step, readback: other.readback };
      });
      expect(() => a.check(mixed)).toThrow();
    },
  );
});

describe("command boundaries", () => {
  it("requires a fresh unchanged confirmation snapshot on each reconnect", async () => {
    const f = journey();
    const refused = await f.command("failed");
    const first = await f.read("failed");
    const last = await f.read("failed");
    const check = () => f.check([refused, first, last]);
    last.reconnectRows.confirmations.reverse();
    check();
    last.reconnectRows.confirmations[0]!.confirmed_at = null;
    expect(check).toThrow("confirmation changed");
    last.reconnectRows = first.reconnectRows;
    expect(check).toThrow("reused confirmation snapshot");
    last.reconnectRows = refused.confirmationRows;
    expect(check).toThrow("reused confirmation snapshot");
  });

  it("observes the actual immediate commit, reconnect and replay without opening tracking", async () => {
    const f = journey();
    const spy = observeTracking();
    try {
      const first = await f.command("succeeded");
      expect(spy.take("sync", first.executionRef)).toEqual(first.result);
      const read = await f.read("succeeded");
      expect(() => spy.take("sync", read.executionRef)).toThrow();
      expect(spy.take("read", read.executionRef)).toEqual(read.result);
      const replay = await f.command("succeeded", "sync", true);
      expect(() => spy.take("sync", first.executionRef)).toThrow();
      expect(spy.take("sync", replay.executionRef)).toEqual(replay.result);
      const check = () =>
        assertRebookEvidenceSequence(
          f.plan,
          f.pair,
          f.armed,
          [first, read, replay],
          "immediate-success",
        );
      check();
      const other = await journey().command("drafting");
      read.followups = other.followups;
      expect(check).toThrow("unexpected follow-up");
    } finally {
      spy.restore();
    }
  });
  it("keeps lost follow-up acknowledgements and extra reads outside retry/replay counts", async () => {
    const f = journey();
    const rollback = await f.command("drafting", "lost_ack");
    const pending = await f.read("drafting");
    const retry = await f.command("succeeded", "lost_ack");
    const recovered = await f.read("succeeded");
    const replay = await f.command("succeeded", "sync", true);
    const reconnect = await f.read("succeeded");
    retry.readback!.rows.orders.reverse();
    replay.followups.reverse();
    expect(rollback.result.progress).toMatchObject({
      kind: "pending",
      eventAction: "none",
    });
    expect(retry.result.progress).toMatchObject({
      kind: "resolved",
      eventAction: "none",
    });
    f.check([rollback, pending, retry, recovered, replay, reconnect]);
    expect(f.pool.connect).toHaveBeenCalledTimes(2);
    expect(() =>
      f.check([rollback, pending, retry, recovered, reconnect]),
    ).toThrow("expected rollback, retry and replay");
    Object.assign(recovered, { readback: replay.readback });
    expect(() =>
      f.check([rollback, pending, retry, recovered, replay]),
    ).toThrow("command evidence");
  });

  it("allows an identified read between each order outcome and its follow-up write", async () => {
    const f = journey();
    const before = await f.read("drafting");
    const rollback = await f.command("drafting");
    const interim = await f.read("succeeded");
    const retry = await f.command("succeeded", "lost_ack");
    const recovered = await f.read("succeeded");
    const replay = await f.command("succeeded", "sync", true);
    const opening = { ...before, beforeSyncOf: rollback.executionRef };
    const closing = { ...interim, beforeSyncOf: retry.executionRef };
    f.check([opening, rollback, closing, retry, recovered, replay]);
    closing.beforeSyncOf = replay.executionRef;
    expect(() =>
      f.check([opening, rollback, closing, retry, recovered, replay]),
    ).toThrow("read before wrong sync");
  });

  it("does not let a read introduce the successful order ahead of the retry", async () => {
    const f = journey();
    const rollback = await f.command("drafting");
    const early = await f.read("succeeded");
    const retry = await f.command("succeeded");
    const replay = await f.command("succeeded", "sync", true);
    const steps = [rollback, early, retry, replay];
    assertRebookFollowupSequence(f.keys, steps);
    expect(() => f.check(steps)).toThrow("read without matching command");
  });

  it("allows a terminal refusal and reconnect but no success evidence or second command", async () => {
    const f = journey();
    const refused = await f.command("failed", "lost_ack");
    const read = await f.read("failed");
    f.check([refused, read]);
    f.check([refused]);
    expect(f.pool.connect).not.toHaveBeenCalled();
    await expect(
      readRebookReplacement(
        f.pool,
        f.plan,
        { ...context, executionRef: refused.executionRef },
        refused.response!,
      ),
    ).rejects.toThrow("expected successful confirmation");
    expect(f.pool.connect).not.toHaveBeenCalled();
    const other = await sequence();
    expect(() => f.check([refused, other.retry, other.replay])).toThrow();
    expect(() =>
      f.check([{ ...refused, readback: other.retry.readback }, read]),
    ).toThrow("unexpected replacement readback");
    refused.response!.data.booking_ref = created;
    expect(() => f.check([refused])).toThrow("recorded response");
    delete refused.response!.data.booking_ref;
    const repeated = await f.command("failed");
    expect(() => f.check([refused, read, repeated])).toThrow(
      "business refusal is terminal",
    );
  });

  it("checks tracking added after the failed event without changing the event", async () => {
    const f = journey();
    const refused = await f.command("failed");
    const { data } = refused.response!;
    f.check([refused]);
    for (const field of [
      "message",
      "followup_ref",
      "followup_status",
      "replacement_operation_ref",
      "replacement_status",
    ]) {
      const saved = data[field];
      data[field] = "wrong";
      expect(() => f.check([refused])).toThrow();
      data[field] = saved;
    }
    Object.assign(refused.rows.events[0]!.public_projection, data);
    expect(() => f.check([refused])).toThrow();
  });

  it("rejects a success read hidden from a terminal refusal", async () => {
    const f = journey();
    const refused = await f.command("failed");
    f.check([refused]);
    const foreign = await journey().issueCommand("succeeded");
    const { executionRef } = refused;
    await readRebookReplacement(
      f.pool,
      f.plan,
      { ...context, executionRef },
      { ...foreign.response!, correlation_ref: executionRef },
    );
    expect(refused.readback).toBeNull();
    expect(() => f.check([refused])).toThrow("unexpected replacement readback");
  });

  it("rejects an unrelated prepared proposal even when all operation keys agree", async () => {
    const a = await sequence();
    const b = await sequence();
    expect(() =>
      assertRebookEvidenceSequence(b.plan, a.pair, a.armed, a.steps),
    ).toThrow("prepared proposal");
    const changed = structuredClone(a.proposal);
    changed.payload.rebook.qualificationHash = "another-qualification";
    changed.payloadHash = computePayloadHash(changed.payload);
    const plan = captureRebookEvidencePlan(a.keys, changed, caller);
    expect(() =>
      assertRebookEvidenceSequence(plan, a.pair, a.armed, a.steps),
    ).toThrow("prepared payload");
  });

  it.each([
    ["taskRef", "task_rebook_2"],
    ["attemptRef", "rebook_2"],
    ["originalVersion", 2],
    ["leaseEpoch", context.leaseEpoch + 1],
  ] as const)("checks the prepared %s before confirmation", (field, value) => {
    const f = journey();
    const keys = { ...f.keys, [field]: value };
    expect(() => captureRebookEvidencePlan(keys, f.proposal, caller)).toThrow(
      "prepared",
    );
  });
});

describe("per-command evidence", () => {
  it("rejects a late retry read that would hide a change on replay", async () => {
    const f = journey();
    const rollback = await f.command("drafting");
    const retry = await f.command("succeeded");
    f.detail.requirements!.validationReference = randomUUID();
    const replay = await f.command("succeeded", "sync", true);
    const steps = [rollback, retry, replay];
    expect(() => f.check(steps)).toThrow("replacement changed on replay");

    async function replaceRetry() {
      retry.readback = await readRebookReplacement(
        f.pool,
        f.plan,
        { ...context, executionRef: retry.executionRef },
        retry.response!,
      );
      f.check(steps);
    }
    await expect(replaceRetry()).rejects.toThrow(
      "duplicate replacement readback",
    );
    expect(f.pool.connect).toHaveBeenCalledTimes(2);
    expect(() => f.check(steps)).toThrow("replacement changed on replay");
  });

  it("rejects first reads taken in reverse order before the retry can be backfilled", async () => {
    const f = journey();
    await f.command("drafting");
    const retry = await f.issueCommand("succeeded");
    const replay = await f.issueCommand("succeeded", "sync", true);
    await f.collect(replay);
    await expect(f.collect(retry)).rejects.toThrow(
      "replacement readback after next command",
    );
    expect(f.pool.connect).toHaveBeenCalledTimes(1);
  });

  it("rejects both first reads deferred until after replay even in retry-first order", async () => {
    const f = journey();
    await f.command("drafting");
    const retry = await f.issueCommand("succeeded");
    f.detail.requirements!.validationReference = randomUUID();
    await f.issueCommand("succeeded", "sync", true);
    await expect(f.collect(retry)).rejects.toThrow(
      "replacement readback after next command",
    );
    expect(f.pool.connect).not.toHaveBeenCalled();
  });

  it("allows repeated verification of the original successful sequence", async () => {
    const f = await sequence();
    f.check(f.steps);
    await expect(
      readRebookReplacement(
        f.pool,
        f.plan,
        { ...context, executionRef: f.replay.executionRef },
        f.replay.response!,
      ),
    ).rejects.toThrow("duplicate replacement readback");
    f.check(f.steps);
    expect(f.pool.connect).toHaveBeenCalledTimes(2);
  });

  it("keeps the current command open after a failed checkout and excludes overlapping reads", async () => {
    const f = journey();
    const rollback = await f.command("drafting");
    const retry = await f.issueCommand("succeeded");
    vi.mocked(f.pool.connect).mockRejectedValueOnce(
      new Error("checkout failed"),
    );
    await expect(f.collect(retry)).rejects.toThrow("checkout failed");

    const pending = f.collect(retry);
    expect(() =>
      captureRebookCommand(f.plan, { ...context, executionRef: randomUUID() }),
    ).toThrow("replacement readback in progress");
    await expect(f.collect(retry)).rejects.toThrow(
      "replacement readback in progress",
    );
    const first = await pending;
    const replay = await f.command("succeeded", "sync", true);
    f.check([rollback, first, replay]);
    expect(f.pool.connect).toHaveBeenCalledTimes(3);
  });

  it("rejects repeated or uncaptured execution identities before checkout", async () => {
    const f = journey();
    await f.command("drafting");
    const retry = await f.issueCommand("succeeded");
    expect(() => captureRebookCommand(f.plan, retry.trusted)).toThrow(
      "repeated command execution",
    );
    const executionRef = randomUUID();
    await expect(
      readRebookReplacement(
        f.pool,
        f.plan,
        { ...retry.trusted, executionRef },
        { ...retry.response!, correlation_ref: executionRef },
      ),
    ).rejects.toThrow("uncaptured replacement command");
    expect(f.pool.connect).not.toHaveBeenCalled();
  });

  it("rejects an omitted command even if the submitted sequence was valid on its own", async () => {
    const f = await sequence();
    f.check(f.steps);
    await f.command("succeeded", "sync", true);
    expect(() => f.check(f.steps)).toThrow("unreported replacement command");
  });

  it.each([
    [{ voiceSessionId: "other-session" }, "session"],
    [{ leaseEpoch: context.leaseEpoch + 1 }, "lease"],
    [{ executionRef: "other-execution" }, "correlation"],
  ] as const)(
    "rejects a mismatched trusted context (%o) before checkout",
    async (change, reason) => {
      const f = await sequence();
      const trusted = {
        ...context,
        executionRef: f.retry.executionRef,
        ...change,
      };
      await expect(
        readRebookReplacement(f.pool, f.plan, trusted, f.retry.response!),
      ).rejects.toThrow(`readback ${reason}`);
      expect(f.pool.connect).toHaveBeenCalledTimes(2);
    },
  );

  it("accepts a refreshed validation reference but rejects editing it in both reads", async () => {
    const f = journey();
    const rollback = await f.command("drafting");
    f.detail.requirements!.validationReference = randomUUID();
    const retry = await f.command("succeeded");
    const replay = await f.command("succeeded", "sync", true);
    const steps = [rollback, retry, replay];
    f.check(steps);
    const other = randomUUID();
    for (const step of [retry, replay])
      step.readback!.detail.requirements!.validationReference = other;
    expect(() => f.check(steps)).toThrow("replacement readback source");
  });

  it("rejects reconstructing a readback even from the original rows and detail", async () => {
    const f = await sequence();
    f.retry.readback = { ...f.retry.readback! };
    expect(() => f.check(f.steps)).toThrow("replacement readback source");
  });

  it("rejects relabelling the command, response and original readback together", async () => {
    const f = await sequence();
    const other = randomUUID();
    f.retry.executionRef = other;
    f.retry.response!.correlation_ref = other;
    f.retry.readback!.executionRef = other;
    expect(() => f.check(f.steps)).toThrow("command execution order");
  });

  it("rejects matching in-place edits to both sets of operation rows", async () => {
    const f = await sequence();
    f.check(f.steps);
    for (const step of [f.retry, f.replay]) {
      for (const rows of [step.rows, step.readback!.rows]) {
        const link = rows.links.find((row) => row.resource_ref === created)!;
        link.link_id = "another-link";
      }
    }
    expect(() => f.check(f.steps)).toThrow("links row lost or changed");
  });

  it("rejects both details from another task with the same operations", async () => {
    const a = await sequence();
    const b = await sequence("task_rebook_2");
    a.check(a.steps);
    b.check(b.steps);
    expect(a.keys.taskRef).not.toBe(b.keys.taskRef);
    expect(a.keys.replacement).toEqual(b.keys.replacement);
    expect(a.retry.readback!.detail.requirements!.validationReference).not.toBe(
      b.retry.readback!.detail.requirements!.validationReference,
    );
    for (const step of ["retry", "replay"] as const)
      a[step].readback!.detail = b[step].readback!.detail;
    expect(() => a.check(a.steps)).toThrow("replacement readback source");
  });

  it("rejects swapping the raw snapshots while keeping both execution labels", async () => {
    const f = await sequence();
    f.check(f.steps);
    const retry = f.retry.readback!;
    const replay = f.replay.readback!;
    expect(retry.rows).not.toBe(replay.rows);
    expect(retry.detail).not.toBe(replay.detail);
    expect(retry.detail).toEqual(replay.detail);
    [retry.rows, replay.rows] = [replay.rows, retry.rows];
    [retry.detail, replay.detail] = [replay.detail, retry.detail];
    expect(() => f.check(f.steps)).toThrow("replacement readback source");
  });

  it("rejects another task with the same operations, or another attempt on the same task", async () => {
    const a = await sequence();
    const task = await sequence("task_rebook_2");
    const attempt = await sequence(a.keys.taskRef, "rebook_2");
    task.check(task.steps);
    attempt.check(attempt.steps);
    for (const b of [task, attempt]) {
      expect(() =>
        a.check([
          a.rollback,
          { ...a.retry, confirmationRows: b.retry.confirmationRows },
          a.replay,
        ]),
      ).toThrow();
      expect(() =>
        a.check([
          a.rollback,
          { ...a.retry, followups: b.retry.followups, result: b.retry.result },
          a.replay,
        ]),
      ).toThrow();
      expect(() =>
        a.check([
          a.rollback,
          a.retry,
          { ...a.replay, replacement: b.replay.replacement },
        ]),
      ).toThrow();
      expect(() => a.check([b.rollback, b.retry, b.replay])).toThrow();
      // Rebuilding a checkout with the local executionRef loses its source.
      const readback = {
        ...b.retry.readback!,
        executionRef: a.retry.executionRef,
      };
      expect(() =>
        a.check([a.rollback, { ...a.retry, readback }, a.replay]),
      ).toThrow("replacement readback source");
    }
    a.retry.readback!.detail = attempt.retry.readback!.detail;
    a.replay.readback!.detail = attempt.replay.readback!.detail;
    expect(() => a.check(a.steps)).toThrow("replacement readback source");
  });

  it.each(["retry", "replay"] as const)(
    "requires the %s response's own booking_ref and fresh detail",
    async (step) => {
      const f = await sequence();
      const success = f[step];
      success.response!.data.booking_ref = "other-order";
      expect(() => f.check(f.steps)).toThrow();
      success.response!.data.booking_ref = created;
      success.readback = null;
      expect(() => f.check(f.steps)).toThrow("missing replacement readback");
    },
  );

  it("rejects moving the retry readback to rollback even with two details", async () => {
    const f = await sequence();
    f.rollback.readback = f.retry.readback;
    f.retry.readback = null;
    expect(() => f.check(f.steps)).toThrow("unexpected replacement readback");
  });

  it("rejects swapped success reads despite identical persisted data", async () => {
    const f = await sequence();
    [f.retry.readback, f.replay.readback] = [
      f.replay.readback,
      f.retry.readback,
    ];
    expect(() => f.check(f.steps)).toThrow("replacement readback execution");
  });

  it("checks both identical details against the captured qualification", async () => {
    const f = journey();
    const rollback = await f.command("drafting");
    f.detail.qualification!.dropoff.address.lat += 1;
    const retry = await f.command("succeeded");
    const replay = await f.command("succeeded", "sync", true);
    expect(() => f.check([rollback, retry, replay])).toThrow(
      "qualification changed",
    );
  });

  it("rejects a valid second snapshot from a different commit with the same order", async () => {
    const f = await sequence();
    const { rows, detail } = f.replay.readback!;
    rows.receipts[1]!.command_id = "different";
    rows.audits[1]!.command_id = "different";
    assertReplacementRequirements(f.plan, [{ ...f.replay, rows, detail }]);
    expect(() => f.check(f.steps)).toThrow("receipts row lost or changed");
  });

  it.each([
    [
      "missing replay response",
      (f: Sequence) => {
        f.replay.response = null;
      },
    ],
    [
      "reused execution",
      (f: Sequence) => {
        f.replay.executionRef = f.retry.executionRef;
      },
    ],
    [
      "swapped response",
      (f: Sequence) => {
        f.replay.response = f.retry.response;
      },
    ],
    [
      "wrong task",
      (f: Sequence) => {
        f.replay.response!.data.task_ref = "task_rebook_2";
      },
    ],
    [
      "wrong operation",
      (f: Sequence) => {
        f.replay.response!.data.operation_ref =
          f.keys.cancellation.operationRef;
      },
    ],
    [
      "success carrying an error",
      (f: Sequence) => {
        f.replay.response!.error_code = "ORDER_VERSION_CHANGED";
      },
    ],
    [
      "wrong replay status",
      (f: Sequence) => {
        f.replay.response!.data.status = "failed";
      },
    ],
    [
      "missing replay marker",
      (f: Sequence) => {
        delete f.replay.response!.data.idempotent_replay;
      },
    ],
    [
      "copied readback",
      (f: Sequence) => {
        f.replay.readback = structuredClone(f.retry.readback);
      },
    ],
    [
      "reused rows",
      (f: Sequence) => {
        f.replay.readback!.rows = f.retry.readback!.rows;
      },
    ],
    [
      "reused detail",
      (f: Sequence) => {
        f.replay.readback!.detail = f.retry.readback!.detail;
      },
    ],
    [
      "wrong order",
      (f: Sequence) => {
        f.retry.readback!.detail.order_id = bookingRef;
      },
    ],
    [
      "lost wheelchair",
      (f: Sequence) => {
        f.retry.readback!.detail.requirements!.requiredCapabilities = [];
      },
    ],
    [
      "confirmation playback",
      (f: Sequence) => {
        f.rollback.confirmationRows.confirmations[1]!.playback_generation++;
      },
    ],
    [
      "tracking reply",
      (f: Sequence) => {
        f.retry.result.response = f.rollback.result.response;
      },
    ],
    [
      "wrong expected order",
      (f: Sequence) => {
        f.replay.expected = { state: "succeeded", orderId: "wrong" };
      },
    ],
    [
      "missing receipt",
      (f: Sequence) => {
        f.retry.cancellation = null;
      },
    ],
  ] as const)("retains strict checks for %s", async (_, mutate) => {
    const f = await sequence();
    mutate(f);
    expect(() => f.check(f.steps)).toThrow();
  });
});

describe("post-commit tracking separation on create_booking_completed", () => {
  const trackingKeys = [
    "original_booking_ref",
    "original_status",
    "cancellation_operation_ref",
    "replacement_operation_ref",
    "replacement_status",
    "followup_ref",
    "followup_status",
    "message",
  ] as const;

  function buildSuccessTracking(
    keys: RebookConfirmationKeys,
    observation: RebookFollowupObservation,
  ): Record<string, unknown> {
    const { progress, response } = observation.result;
    return {
      original_booking_ref: keys.originalOrderId,
      original_status: "cancelled",
      cancellation_operation_ref: keys.cancellation.operationRef,
      replacement_operation_ref: keys.replacement.operationRef,
      replacement_status: progress.creation?.state ?? "unknown",
      ...(progress.pendingEvent
        ? { followup_ref: progress.pendingEvent.eventRef }
        : {}),
      followup_status: progress.resolvedEvent
        ? "resolved"
        : progress.pendingEvent
          ? "pending"
          : progress.kind === "not_needed"
            ? "not_needed"
            : "unknown",
      message: response.message,
    };
  }

  async function resolvedSequenceWithTracking(
    mutateRetryData?: (data: Record<string, unknown>) => void,
  ) {
    const f = journey();
    const rollback = await f.command("drafting");
    const rawRetry = await f.issueCommand("succeeded");
    Object.assign(
      rawRetry.response!.data,
      buildSuccessTracking(f.keys, rawRetry),
    );
    mutateRetryData?.(rawRetry.response!.data);
    const retry = await f.collect(rawRetry);
    const replay = await f.command("succeeded", "sync", true);
    return { f, rollback, retry, replay, steps: [rollback, retry, replay] };
  }

  it("accepts a reply carrying all post-commit tracking fields while the event carries none (resolved)", async () => {
    const { f, retry, steps } = await resolvedSequenceWithTracking();
    for (const field of trackingKeys) {
      expect(retry.response!.data).toHaveProperty(field);
      expect(retry.rows.events[0]!.public_projection).not.toHaveProperty(field);
    }
    f.check(steps);
  });

  it("accepts an immediate-success reply carrying tracking fields without followup_ref while the event carries none", async () => {
    const f = journey();
    const rawFirst = await f.issueCommand("succeeded");
    const tracking = buildSuccessTracking(f.keys, rawFirst);
    expect(tracking).not.toHaveProperty("followup_ref");
    expect(tracking.followup_status).toBe("not_needed");
    Object.assign(rawFirst.response!.data, tracking);
    const first = await f.collect(rawFirst);
    const replay = await f.command("succeeded", "sync", true);
    const check = () =>
      assertRebookEvidenceSequence(
        f.plan,
        f.pair,
        f.armed,
        [first, replay],
        "immediate-success",
      );
    check();
  });

  it.each(trackingKeys)(
    "rejects a wrong post-commit tracking value for %s",
    async (field) => {
      const { f, steps } = await resolvedSequenceWithTracking((data) => {
        data[field] = "wrong";
      });
      expect(() => f.check(steps)).toThrow();
    },
  );

  it.each(trackingKeys)(
    "rejects a reply missing one post-commit tracking field (%s)",
    async (field) => {
      const { f, steps } = await resolvedSequenceWithTracking((data) => {
        delete data[field];
      });
      expect(() => f.check(steps)).toThrow();
    },
  );

  it("rejects a reply carrying only a single tracking field (message)", async () => {
    const f = journey();
    const rollback = await f.command("drafting");
    const rawRetry = await f.issueCommand("succeeded");
    rawRetry.response!.data.message = rawRetry.result.response.message;
    const retry = await f.collect(rawRetry);
    const replay = await f.command("succeeded", "sync", true);
    expect(() => f.check([rollback, retry, replay])).toThrow(
      "missing tracking field",
    );
  });

  it("rejects an unexpected followup_ref on immediate-success", async () => {
    const f = journey();
    const rawFirst = await f.issueCommand("succeeded");
    Object.assign(rawFirst.response!.data, {
      ...buildSuccessTracking(f.keys, rawFirst),
      followup_ref: "evt_unexpected_followup",
    });
    const first = await f.collect(rawFirst);
    const replay = await f.command("succeeded", "sync", true);
    expect(() =>
      assertRebookEvidenceSequence(
        f.plan,
        f.pair,
        f.armed,
        [first, replay],
        "immediate-success",
      ),
    ).toThrow("unexpected followup_ref");
  });

  it.each(trackingKeys)(
    "rejects create_booking_completed polluted with tracking field %s (with tracking reply)",
    async (field) => {
      const { f, retry, replay, steps } = await resolvedSequenceWithTracking();
      for (const rows of [
        retry.rows,
        retry.readback!.rows,
        replay.rows,
        replay.readback!.rows,
      ]) {
        rows.events[0]!.public_projection[field] = retry.response!.data[field];
      }
      expect(() => f.check(steps)).toThrow(
        `unexpected tracking field in event: ${field}`,
      );
    },
  );

  it.each(trackingKeys)(
    "rejects create_booking_completed polluted with tracking field %s (without tracking reply)",
    async (field) => {
      const f = await sequence();
      for (const rows of [
        f.retry.rows,
        f.retry.readback!.rows,
        f.replay.rows,
        f.replay.readback!.rows,
      ]) {
        rows.events[0]!.public_projection[field] = "polluted";
      }
      expect(() => f.check(f.steps)).toThrow(
        `unexpected tracking field in event: ${field}`,
      );
    },
  );
});
