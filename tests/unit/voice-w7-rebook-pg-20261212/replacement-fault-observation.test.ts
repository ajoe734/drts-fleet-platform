import { randomUUID } from "node:crypto";
import type {
  BookingQualification,
  BookingRequirements,
  NativeConfirmationUtterance,
  OwnedOrderRecord,
  VoiceToolExecutionResult,
} from "@drts/contracts";
import type { Pool } from "pg";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { computePayloadHash } from "../../../apps/api/src/common/idempotency/canonical-json";
import { newVoiceOrderDefaults } from "../../../apps/api/src/modules/owned-mobility/voice-order-preparation";
import * as eligibility from "../../../apps/api/src/modules/vehicle-eligibility/booking-requirements";
import type { VoiceApplicationEventRecord } from "../../../apps/api/src/modules/voice-booking/voice-booking.repository";
import {
  qualificationHash,
  rebookEvent,
  rebookReadbackVersion,
  rebookRefs,
  rebookSeal,
  requestProjection,
} from "../../../apps/api/src/modules/voice-booking/voice-rebook-preflight";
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

function prepare({ place, ports }: ReturnType<typeof createJourneyHarness>) {
  const products = ports["domain"]!.products!;
  const active = products.getRuntimeServiceProductByType(product)!;
  const policy = products.assertRuntimeProfileServiceProductActive(
    "ordinary_taxi",
    product,
  );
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
    policyVersion: `voice-v1:${qualification.scopeVersion}:${policy.updatedAt}:${active.updatedAt}`,
    validationReference: randomUUID(),
  };
  const now = new Date().toISOString();
  const original: OwnedOrderRecord = {
    ...newVoiceOrderDefaults(),
    orderId: bookingRef,
    orderNo: "VOICE-original",
    orderSource: "phone",
    orderDomain: "owned",
    serviceBucket: "standard_taxi",
    dispatchSemantics: "realtime",
    timingMode: "on_demand",
    serviceProductCode: "taxi_realtime",
    runtimeProfileCode: "ordinary_taxi",
    businessDispatchSubtype: null,
    status: "created",
    pickup: pickup.address,
    dropoff: dropoff.address,
    passenger: requirements.passengerContact,
    bookingRequirements: {
      ...requirements,
      passengerCount: 1,
      requiredCapabilities: [],
    },
    callId: session.callId,
    voiceIntentId: keys.original.intentId,
    aggregateVersion: keys.originalVersion,
    recordingId: null,
    reservationWindowStart: null,
    reservationWindowEnd: null,
    luggageCount: 0,
    notes: null,
    complianceFlags: [],
    createdAt: now,
    updatedAt: now,
  };
  const timing = {
    mode: "scheduled" as const,
    pickup_at: requestedAt,
    time_zone: qualification.timeZone,
  };
  const projection = requestProjection(
    original,
    {
      passenger_count: requirements.passengerCount,
      required_capabilities: requirements.requiredCapabilities,
      timing,
    },
    session.callId,
    keys.leaseEpoch,
    session.scopeId,
    qualification.scopeVersion,
  );
  const resourceVersion = String(keys.originalVersion);
  const event = {
    voiceSessionId: session.sid,
    taskRef: keys.taskRef,
    operationRef: null,
    handoffRef: null,
    occurredAt: now,
    createdAt: now,
  };
  const requestRef = "rebook_request";
  const events: VoiceApplicationEventRecord[] = [
    {
      ...event,
      applicationEventId: randomUUID(),
      eventRef: requestRef,
      eventSequence: 1,
      eventType: rebookEvent,
      resourceVersion,
      causationRef: null,
      publicProjection: projection,
    },
    {
      ...event,
      applicationEventId: randomUUID(),
      eventRef: keys.attemptRef,
      eventSequence: 2,
      eventType: "booking_replacement_preflight",
      resourceVersion: null,
      causationRef: requestRef,
      publicProjection: {},
    },
  ];
  const expiresAt = projection.expires_at;
  const rebook = {
    ...verified.binding,
    originalVersion: keys.originalVersion,
    originalStatus: original.status,
    originalHash: projection.original_hash,
    identityGrantRef: "booking-grant",
    lease: keys.leaseEpoch,
    product,
    expiresAt,
    dispatchHash: null,
    qualificationHash: qualificationHash({
      callerPhone: caller,
      bookingQualification: qualification,
      bookingRequirements: requirements,
    }),
  };
  const refs = rebookRefs(keys.attemptRef);
  const shared = {
    voiceSessionId: session.sid,
    taskRef: keys.taskRef,
    proposalVersion: 1,
    resourceRefs: [bookingRef],
    resourceVersions: { [bookingRef]: resourceVersion },
    identityGrantRef: rebook.identityGrantRef,
    readbackVersion: rebookReadbackVersion,
    expiresAt,
  };
  const locations = ["pickup", "dropoff"];
  const payload = {
    qualificationScope,
    scopeOwner: { brandId: session.brandId, operatingUnitId: null },
    timing,
    passengerCount: requirements.passengerCount,
    requiredCapabilities: requirements.requiredCapabilities,
    rebook,
    readbackSeal: rebookSeal("replacement", locations),
  };
  const prepared = {
    ...keys.replacement,
    ...shared,
    proposalId: randomUUID(),
    proposalRef: refs.create,
    effect: "create_booking",
    status: "prepared",
    confirmationPurpose: "create_booking",
    authoritativeReadback: "replacement",
    locationEvidenceRefs: locations,
    policyVersion: requirements.policyVersion,
    payload,
    payloadHash: computePayloadHash(payload),
  };
  const plan = captureRebookEvidencePlan(keys, prepared, caller);
  const record = { ...prepared, status: "awaiting_confirmation" };
  const cancelPayload = {
    bookingRef,
    expectedAggregateVersion: keys.originalVersion,
    rebook,
    replacementHash: record.payloadHash,
    readbackSeal: rebookSeal("cancellation", []),
  };
  const cancelled = {
    ...keys.cancellation,
    ...shared,
    proposalId: randomUUID(),
    proposalRef: refs.cancel,
    effect: "cancel_booking",
    status: "consumed",
    confirmationPurpose: "cancel_booking",
    authoritativeReadback: "cancellation",
    locationEvidenceRefs: [],
    payload: cancelPayload,
    payloadHash: computePayloadHash(cancelPayload),
  };
  function capture(role: "cancellation" | "replacement") {
    const cancel = role === "cancellation";
    const confirmationId = randomUUID();
    return captureRebookConfirmation(
      keys,
      role,
      {
        proposal: {
          ...(cancel ? cancelled : record),
          status: "awaiting_confirmation",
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
  return { plan, pair, armed, record, cancelled, original, events, detail };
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
  const lineBindingId = "line-rebook-1";
  const before = operations();
  const after = operations();
  // Every checkout gets its own event buffer, including a second dispatch
  // in the repeated-write test. The harness proxies preserve this property.
  function client() {
    const staged: VoiceApplicationEventRecord[] = [];
    return {
      staged,
      query: vi.fn(async (sql: string, params?: unknown[]) => {
        if (sql === "COMMIT") events.push(...staged.splice(0));
        if (sql === "ROLLBACK") staged.length = 0;
        let rows: unknown[] = [];
        if (sql.includes("FROM admin.feature_flags")) {
          rows = sql.includes("ANY($1") ? [] : [{ enabled: false }];
        } else if (sql.includes("FROM voice.line_binding")) {
          rows = [
            {
              line_binding_id: String(params?.[0] ?? lineBindingId),
              dnis: "0255501001",
              brand_id: session.brandId,
            },
          ];
        } else if (
          sql.includes("FROM admin.phase1_vehicle_eligibility_matrix")
        ) {
          rows = [{ record: matrix }];
        }
        return {
          rows,
          command: sql,
        };
      }),
      release: vi.fn(),
    };
  }
  const creation = client();
  const { query, release } = creation;
  const tracking = client();
  const pool = {
    connect: vi
      .fn(async () => client())
      .mockResolvedValueOnce(creation)
      .mockResolvedValueOnce(tracking),
    query:
      vi.fn<() => Promise<{ rows: (RebookRows | RebookConfirmationRows)[] }>>(),
  };
  const h = createJourneyHarness({
    pool: pool as unknown as Pool,
    paymentRefund: {} as never,
  });
  onTestFinished(h.close);
  const { plan, pair, armed, record, cancelled, original, events, detail } =
    prepare(h);
  const matrix = h.ports["domain"]!.vehicleEligibility!.listMatrix().find(
    (row) => row.licenseType === "taxi",
  )!;
  matrix.supportedProducts.push(product);
  matrix.seatCount = 6;
  // #4208 requires a synthetic six-person wheelchair plan. Real taxi policy
  // sends it to a human. Stub only that eligibility decision for this exact
  // qualification, keeping the product, matrix, seal and expiry checks live.
  const check = eligibility.bookingRequirementFailures;
  const capacity = vi
    .spyOn(eligibility, "bookingRequirementFailures")
    .mockImplementation((requirements, row) =>
      requirements === detail.requirements && row === matrix
        ? []
        : check(requirements, row),
    );
  onTestFinished(() => capacity.mockRestore());
  Object.assign(h.database, { getActiveTransactionClient: () => undefined });
  vi.spyOn(h.service, "getOrderForRead").mockResolvedValue({
    ...original,
    status: "cancelled",
    aggregateVersion: keys.originalVersion + 1,
  });
  const confirmationRows = structuredClone(armed);
  pool.query
    .mockResolvedValueOnce({ rows: [before] })
    .mockResolvedValueOnce({ rows: [armed] })
    .mockResolvedValueOnce({ rows: [after] })
    .mockResolvedValueOnce({ rows: [confirmationRows] });
  const { answer } = pair.replacement;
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
  context.authorizedOrderIds.push(bookingRef);
  const intents = [
    {
      ...verified.cancellation,
      action: "cancel_booking",
      status: "committed",
      targetResourceType: "order",
      targetResourceRef: bookingRef,
      boundOrderId: bookingRef,
    },
    {
      ...verified.creation,
      action: "create_owned_order",
      status: "drafting",
      boundOrderId: null,
    },
  ];
  function slot(role: "cancellation" | "replacement") {
    const consumed = role === "cancellation";
    const proposal = consumed ? cancelled : record;
    const { ticket, answer } = pair[role];
    return {
      ...proposal,
      confirmationId: answer.confirmationId,
      action: proposal.effect,
      confirmationMethod: ticket.confirmation_method,
      snapshotHash: ticket.snapshot_hash,
      leaseEpoch: ticket.lease_epoch,
      readbackPlaybackId: ticket.readback_playback_id,
      state: consumed ? "consumed" : "awaiting_answer",
      decision: consumed ? "confirm" : null,
      inputEpoch: 0,
      sourceUtteranceRefs: consumed ? [answer.sourceUtteranceRef] : [],
      armedAfterPlaybackSeq: answer.startedAfterPlaybackSeq,
      playbackGeneration: answer.playbackGeneration,
      evidence: {
        proposalRef: proposal.proposalRef,
        proposalVersion: proposal.proposalVersion,
        effect: proposal.effect,
        readbackVersion: proposal.readbackVersion,
        authoritativeReadback: proposal.authoritativeReadback,
        armedAtInputEpoch: 0,
        priorUtteranceRefs: consumed
          ? []
          : [pair.cancellation.answer.sourceUtteranceRef],
        ...(consumed ? { confirmationUtterance: answer } : {}),
      },
    };
  }
  const previous = slot("cancellation");
  const active = slot("replacement");
  Object.assign(h.repository, {
    async findSessionById() {
      return {
        ...trusted,
        callId: session.callId,
        lineBindingId,
        inputEpoch: 0,
        dialogState: "confirming",
        activeConfirmationId: answer.confirmationId,
      };
    },
    async findResourceScopeById() {
      return {
        scopeId: session.scopeId,
        brandId: session.brandId,
        status: "active",
        version: detail.qualification.scopeVersion,
      };
    },
    async listActiveIdentityGrants() {
      return [
        {
          voiceSessionId: session.sid,
          purpose: "booking_access",
          grantRef: record.identityGrantRef,
          revokedAt: null,
          expiresAt: record.expiresAt,
          allowedResourceRefs: [bookingRef],
        },
      ];
    },
    async findIntentById(id: string) {
      return intents.find((i) => i.intentId === id) ?? null;
    },
    async findIntentByOperationRef(sid: string, ref: string) {
      return (
        intents.find(
          (i) => i.voiceSessionId === sid && i.operationRef === ref,
        ) ?? null
      );
    },
    async findProposalByRef(ref: string) {
      return [record, cancelled].find((p) => p.proposalRef === ref) ?? null;
    },
    async findConsumedProposalConfirmation(sid: string, id: string) {
      return sid === session.sid && id === cancelled.proposalId
        ? previous
        : null;
    },
    async findActiveSessionConfirmation() {
      return active;
    },
    async findResolvedLocationByRef(_: string, ref: string) {
      return ref === "pickup"
        ? detail.qualification.pickup
        : detail.qualification.dropoff;
    },
    async listApplicationEvents(
      _sid: string,
      _after: number,
      tx?: ReturnType<typeof client>,
    ) {
      return structuredClone([...events, ...(tx?.staged ?? [])]);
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
  const append = vi
    .spyOn(h.repository, "appendApplicationEvent")
    .mockImplementation(async (input, tx) => {
      if (!tx || !("staged" in tx) || !Array.isArray(tx.staged))
        throw new Error("missing event transaction");
      const { staged } = tx;
      const event = {
        taskRef: null,
        operationRef: null,
        handoffRef: null,
        resourceVersion: null,
        causationRef: null,
        ...input,
        applicationEventId: randomUUID(),
        eventSequence: events.length + staged.length + 1,
        createdAt: input.occurredAt,
      };
      staged.push(event);
      return event;
    });
  // Only the independent post-rollback projections consume the queued views.
  // Confirmation and tracking both re-read receipts under their own locks.
  const views = vi
    .fn<typeof h.repository.findOperationReceiptByExecutionRef>()
    .mockResolvedValueOnce(receipt("cancellation", "succeeded"))
    .mockResolvedValueOnce(null);
  vi.spyOn(
    h.repository,
    "findOperationReceiptByExecutionRef",
  ).mockImplementation(async (sid, ref, tx) => {
    if (!tx) return views(sid, ref);
    return sid === session.sid && ref === keys.cancellation.operationRef
      ? receipt("cancellation", "succeeded")
      : null;
  });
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
    tracking,
    events,
    append,
    intents,
    active,
    capacity,
    matrix,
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
  it.each([
    "request",
    "preflight",
    "authorization",
    "prior answer",
    "cancellation receipt",
  ] as const)(
    "refuses a missing %s before consumption or tracking",
    async (missing) => {
      const f = fixture();
      switch (missing) {
        case "request":
          f.events.shift();
          break;
        case "preflight":
          f.events.pop();
          break;
        case "authorization":
          f.context.authorizedOrderIds.length = 0;
          break;
        case "prior answer":
          vi.spyOn(
            f.h.repository,
            "findConsumedProposalConfirmation",
          ).mockResolvedValue(null);
          break;
        case "cancellation receipt":
          vi.mocked(
            f.h.repository.findOperationReceiptByExecutionRef,
          ).mockResolvedValue(null);
          break;
      }
      const result = await f.dispatch(
        {
          name: "respond_to_confirmation",
          args: { proposal_ref: f.record.proposalRef, decision: "confirm" },
        },
        f.context,
      );
      expect(result).toMatchObject({
        outcome: "rejected",
        error_code: "CAPABILITY_UNAVAILABLE",
      });
      expect(
        f.query.mock.calls.some(([sql]) =>
          sql.includes("UPDATE voice.confirmation"),
        ),
      ).toBe(false);
      expect(f.h.service.createVoiceOrder).not.toHaveBeenCalled();
      expect(f.append).not.toHaveBeenCalled();
      expect(f.pool.connect).toHaveBeenCalledOnce();
    },
  );

  it("keeps the synthetic capacity exception out of the real taxi policy", () => {
    const f = fixture();
    f.capacity.mockRestore();
    expect(
      eligibility.bookingRequirementFailures(f.detail.requirements, f.matrix),
    ).toEqual(["BOOKING_REQUIREMENTS_UNSUPPORTED"]);
  });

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
          JSON.stringify({ confirmationUtterance: answer }),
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
    // Keep the simulated store internally consistent. The observer must
    // compare the SQL intent with the independently captured plan.
    f.record.intentId = keys.original.intentId;
    f.active.intentId = keys.original.intentId;
    f.intents[1]!.intentId = keys.original.intentId;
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
    const runQuery = f.query.getMockImplementation()!;
    f.query.mockImplementation(async (sql) => {
      if (sql === "ROLLBACK") throw new Error("offline rollback failure");
      return runQuery(sql);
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
    expect(f.pool.connect).toHaveBeenCalledTimes(2);
    expect(f.release.mock.invocationCallOrder[0]).toBeLessThan(
      f.pool.connect.mock.invocationCallOrder[1]!,
    );
    expect(f.tracking.query.mock.calls.map(([sql]) => sql)).toEqual([
      "BEGIN",
      "COMMIT",
    ]);
    expect(f.append).toHaveBeenCalledOnce();
    expect(Reflect.get(f.append.mock.calls[0]![1]!, "staged")).toBe(
      f.tracking.staged,
    );
    expect(f.append.mock.invocationCallOrder[0]).toBeGreaterThan(
      f.tracking.query.mock.invocationCallOrder[0]!,
    );
    expect(f.append.mock.invocationCallOrder[0]).toBeLessThan(
      f.tracking.query.mock.invocationCallOrder[1]!,
    );
    expect(f.events.slice(2)).toMatchObject([
      {
        eventType: "rebook_followup_pending",
        operationRef: keys.replacement.operationRef,
        publicProjection: { creation: null, formalCaseAccepted: false },
      },
    ]);
    expect(f.tracking.release).toHaveBeenCalledOnce();
    expect(f.pool.query).toHaveBeenCalledTimes(4);
    const reads = f.pool.query.mock.invocationCallOrder;
    expect(reads[1]).toBeLessThan(f.execute.mock.invocationCallOrder[0]!);
    expect(reads[2]).toBeGreaterThan(
      f.tracking.release.mock.invocationCallOrder[0]!,
    );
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
