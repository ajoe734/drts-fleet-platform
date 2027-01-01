import { randomUUID } from "node:crypto";
import { expect, vi } from "vitest";
import {
  voiceAgentToolCallSchema,
  type OwnedOrderRecord,
  type BookingRequirements,
} from "@drts/contracts";
import { AuditNotificationService } from "../../../apps/api/src/modules/audit-notification/audit-notification.service";
import { ServiceProductService } from "../../../apps/api/src/modules/service-product/service-product.service";
import { ServiceAreaService } from "../../../apps/api/src/modules/service-area/service-area.service";
import { VehicleEligibilityService } from "../../../apps/api/src/modules/vehicle-eligibility/vehicle-eligibility.service";
import { VoiceBookingDraftService } from "../../../apps/api/src/modules/voice-booking/voice-booking-draft.service";
import {
  VoiceBookingRepository,
  type VoiceIntentRecord,
  type VoiceProposalRecord,
  type VoiceApplicationEventRecord,
} from "../../../apps/api/src/modules/voice-booking/voice-booking.repository";
import { VoiceConfirmationService } from "../../../apps/api/src/modules/voice-booking/voice-confirmation.service";
import { VoiceDomainToolPorts } from "../../../apps/api/src/modules/voice-booking/voice-domain-tool-ports";

// Storage, asserted phone, ORDERCORE and follow-up delivery are local doubles.
// Real tool parsing, formal qualification, product policy, service area,
// confirmation transitions, row mapping and receipt projections run offline.
export function fixture({ withMatrix = true } = {}) {
  const sid = "call-session";
  const session = {
    voiceSessionId: sid,
    callId: "call",
    controlOwner: "ai",
    dialogState: "active",
    leaseEpoch: 1,
    routeProfileVersion: 1,
    sessionVersion: 2,
    inputEpoch: 1,
    pendingInput: false,
    resourceScopeId: "scope",
    lineBindingId: "line-rebook-1",
    activeConfirmationId: null as string | null,
  };
  const scope = {
    brandId: "brand",
    scopeId: "scope",
    version: 7,
    status: "active",
    runtimeMapping: {
      runtimeProfileCode: "ordinary_taxi",
      serviceProductCode: "taxi_realtime",
    },
  };
  const passenger = { name: "原乘客", phone: "0911111111" };
  const order = {
    brandId: scope.brandId,
    resourceScopeId: scope.scopeId,
    passenger,
    bookingRequirements: {
      passengerCount: 1,
      luggageCount: 0,
      luggageSize: "standard",
      requiredCapabilities: [],
      bookerContact: { ...passenger },
      passengerContact: { ...passenger },
      driverContactRole: "passenger",
      policyVersion: "fixture-v1",
      validationReference: "fixture-ref",
    } as BookingRequirements | undefined,
    orderId: "original",
    status: "created",
    aggregateVersion: 3,
    serviceBucket: "business_dispatch",
    serviceProductCode: "enterprise_dispatch",
    runtimeProfileCode: "business_dispatch",
    dispatchSemantics: "reservation",
    createdAt: new Date(Date.now() - 3_600_000).toISOString(),
    reservationWindowStart: new Date(Date.now() + 7_200_000).toISOString(),
    luggageCount: 0,
    pickup: { address: "甲地", lat: 25.05, lng: 121.55 },
    dropoff: { address: "乙地", lat: 25.07, lng: 121.55 },
    cancelableUntil: new Date(Date.now() + 600_000).toISOString(),
    cancellationFeeMinor: 75,
  };
  function setLuggage(count: number) {
    order.luggageCount = count;
    order.bookingRequirements!.luggageCount = count;
  }
  const point = (address: string, lat: number) => ({
    address: { address, lat, lng: 121.55 },
    validUntil: new Date(Date.now() + 300_000).toISOString(),
    resolutionVersion: "1",
    selectedCandidateId: address,
    entranceId: null,
    rawText: address,
  });
  const pickup = point("甲地", 25.05);
  const dropoff = point("乙地", 25.07);
  const other = point("丙地", 25.09);
  const intents = new Map<string, VoiceIntentRecord>();
  const proposals = new Map<string, VoiceProposalRecord>();
  const events: VoiceApplicationEventRecord[] = [];
  const slots = new Map<string, Record<string, unknown>>();
  const commands: unknown[][] = [];
  const faults = { createReceipt: false };
  const registration = {
    licenseType: "taxi" as string | null,
    licenseClass: "taxi",
  };
  // `stopped` turns the global stop on. `unreadable` makes that read fail and,
  // like PostgreSQL, fails every later statement until a savepoint rollback.
  const killSwitch = { stopped: false, unreadable: false };
  let aborted = false;
  let savedOrder: typeof order;
  const query = async (sql: string, v: unknown[] = []) => {
    const rows = (...rows: unknown[]) => ({ rows });
    if (sql === "ROLLBACK TO SAVEPOINT voice_kill_switch_check") {
      aborted = false;
      return rows();
    }
    if (aborted) throw new Error("current transaction is aborted");
    if (/^(RELEASE )?SAVEPOINT voice_kill_switch_check$/.test(sql))
      return rows();
    if (sql.includes("FROM reg.phase1_registry_vehicles"))
      return rows({ license_type: registration.licenseType });
    if (sql.includes("FROM reg.vehicles"))
      return rows({ license_class: registration.licenseClass });
    if (sql.includes("INSERT INTO voice.application_event")) {
      return rows({
        application_event_id: randomUUID(),
        event_ref: v[0],
        voice_session_id: v[1],
        event_sequence: events.length + 1,
        task_ref: v[2],
        operation_ref: v[3],
        handoff_ref: v[4],
        resource_version: v[5],
        causation_ref: v[6],
        event_type: v[7],
        public_projection: JSON.parse(String(v[8])),
        occurred_at: v[9],
        created_at: v[9],
      });
    }
    if (sql.startsWith("LOCK TABLE ops.phase1_service_products")) return rows();
    if (sql.startsWith("LOCK TABLE admin.phase1_vehicle_eligibility_matrix")) {
      matrixReads.push("share");
    } else if (sql.includes("FROM admin.phase1_vehicle_eligibility_matrix")) {
      matrixReads.push("read");
      const records = await domain.vehicleMatrix!.loadAll();
      return rows(...records.map((record) => ({ record })));
    } else if (sql === "SAVEPOINT voice_rebook_effect") {
      savedOrder = structuredClone(order);
    } else if (sql === "ROLLBACK TO SAVEPOINT voice_rebook_effect") {
      Object.assign(order, savedOrder);
    } else if (sql.includes("INSERT INTO voice.confirmation")) {
      slots.set(String(v[0]), {
        confirmation_id: v[0],
        voice_session_id: v[1],
        intent_id: v[2],
        draft_version: v[3],
        action: v[4],
        confirmation_method: "speech_llm",
        snapshot_hash: v[5],
        readback_playback_id: v[6],
        input_epoch: v[7],
        lease_epoch: v[9],
        evidence: JSON.parse(String(v[10])),
        state: "readback_playing",
        expires_at: v[11],
        proposal_id: v[12],
        confirmation_purpose: v[13],
        playback_generation: v[14],
      });
    } else if (sql.includes("UPDATE voice.session")) {
      if (sql.includes("active_confirmation_id"))
        session.activeConfirmationId =
          !sql.includes("active_confirmation_id = NULL") && v[1]
            ? String(v[1])
            : null;
    } else if (sql.includes("UPDATE voice.confirmation")) {
      const slot = slots.get(String(v[0]));
      if (
        sql.includes("SET state = 'awaiting_answer'") &&
        slot?.state === "readback_playing"
      ) {
        Object.assign(slot, {
          state: "awaiting_answer",
          evidence: {
            ...(slot.evidence as object),
            armedAtInputEpoch: session.inputEpoch,
          },
          armed_after_playback_seq: v[2],
          playback_generation: v[3],
        });
        return rows(slot);
      }
      if (sql.includes("SET state = 'consumed'") && slot) {
        Object.assign(slot, {
          state: "consumed",
          decision: "confirm",
          source_utterance_refs: JSON.parse(String(v[1])),
          evidence: {
            ...(slot.evidence as object),
            ...JSON.parse(String(v[3] ?? "{}")),
          },
          confirmed_at: v[2],
        });
      }
      if (sql.includes("SET state = 'invalidated'")) {
        for (const value of slots.values())
          if (value.state !== "consumed" && (!slot || slot === value))
            value.state = "invalidated";
      }
    } else if (sql.includes("FROM voice.confirmation")) {
      return rows(
        ...[...slots.values()].filter(
          (value) =>
            value.voice_session_id === v[0] &&
            (v[1]
              ? value.proposal_id === v[1] && value.state === "consumed"
              : value.confirmation_id === session.activeConfirmationId),
        ),
      );
    } else if (sql.includes("INSERT INTO voice.command_receipt")) {
      if (faults.createReceipt) throw new Error("receipt write failed");
      commands.push(v);
      return rows({ command_id: v[0] });
    } else if (sql.includes("i.status AS intent_status")) {
      const intent = [...intents.values()].find(
        (i) => i.voiceSessionId === v[0] && i.operationRef === v[1],
      );
      if (!intent) return rows();
      const cmd = commands.find((c) => c[1] === intent.intentId);
      return rows({
        intent_id: intent.intentId,
        operation_ref: intent.operationRef,
        task_ref: intent.taskRef,
        action: intent.action,
        effect: intent.effect,
        intent_status: intent.status,
        bound_order_id: intent.boundOrderId,
        intent_updated_at: new Date(),
        receipt_status:
          access.receipt?.intentId === intent.intentId
            ? access.receipt.status
            : null,
        ...(cmd
          ? {
              receipt_status: "succeeded",
              order_id: cmd[5],
              brand_id: cmd[2],
              call_id: cmd[3],
            }
          : {}),
      });
    } else if (sql.includes("FROM voice.location_task")) {
      if (
        sql.includes("location_ref = $2") &&
        (v[1] === "pickup" || v[1] === "dropoff")
      ) {
        return rows({ location_task_ref: `loc_task_${v[1]}` });
      }
      return rows();
    } else if (sql.includes("FROM voice.proposal")) {
      return rows(
        ...[...proposals.values()]
          .filter((p) => p.voiceSessionId === v[0] && p.intentId === v[1])
          .sort((a, b) => b.proposalVersion - a.proposalVersion)
          .map((p) => ({
            proposal_ref: p.proposalRef,
            proposal_version: p.proposalVersion,
            status: p.status,
          })),
      );
    } else if (sql.includes("FROM voice.line_binding")) {
      return rows({
        line_binding_id: String(v[0] ?? "line-rebook-1"),
        dnis: "0255501001",
        brand_id: scope.brandId,
      });
    } else if (sql.includes("FROM admin.feature_flags")) {
      if (killSwitch.unreadable) {
        aborted = true;
        throw new Error('relation "admin.feature_flags" does not exist');
      }
      return sql.includes("ANY($1")
        ? rows()
        : rows({ enabled: killSwitch.stopped });
    } else if (
      !/FROM voice\.(session|resource_scope)|INTO voice\.(draft_revision|booking_audit_intent)|FROM crm\.phase1_call_sessions/.test(
        sql,
      )
    ) {
      throw new Error(sql);
    }
    return rows();
  };
  const tx = { query };
  const access = {
    active: true,
    grantRef: "grant1",
    revokeAtTransaction: false,
    reads: [] as boolean[],
    links: [] as Record<string, unknown>[],
    receipt: null as Record<string, unknown> | null,
  };
  const repo = new VoiceBookingRepository({
    isEnabled: () => true,
    query,
  } as never);
  const appendEvent = repo.appendApplicationEvent.bind(repo);
  Object.assign(repo, {
    withTransaction: async (work: (client: typeof tx) => Promise<unknown>) => {
      if (access.revokeAtTransaction) access.active = false;
      aborted = false;
      const before = structuredClone({
        slots,
        proposals,
        session,
        intents,
        events,
        commands,
        links: access.links,
        order,
      });
      try {
        return await work(tx);
      } catch (error) {
        Object.assign(session, before.session);
        Object.assign(order, before.order);
        events.splice(0, events.length, ...before.events);
        commands.splice(0, commands.length, ...before.commands);
        access.links.splice(0, access.links.length, ...before.links);
        intents.clear();
        for (const [id, value] of before.intents) intents.set(id, value);
        slots.clear();
        proposals.clear();
        for (const [id, value] of before.slots) slots.set(id, value);
        for (const [id, value] of before.proposals) proposals.set(id, value);
        throw error;
      } finally {
        aborted = false;
      }
    },
    findSessionById: async () => session,
    findResourceScopeById: async () => scope,
    // This fixture has one scope, and every order belongs to it.
    findOrdersInSessionScope: async (_sid: string, ids: readonly string[]) =>
      new Map(ids.map((id) => [id, order])),
    findResolvedLocationByRef: async (_sid: string, ref: string) =>
      ref === "pickup"
        ? pickup
        : ref === "dropoff"
          ? dropoff
          : ref === "other"
            ? other
            : null,
    findLocationTaskByRef: async (key: string) => {
      if (key !== "loc_task_pickup" && key !== "loc_task_dropoff") return null;
      const field = key === "loc_task_pickup" ? "pickup" : "dropoff";
      const resolvedLocation = field === "pickup" ? pickup : dropoff;
      const now = new Date().toISOString();
      return {
        locationTaskId: key,
        locationTaskRef: key,
        voiceSessionId: sid,
        taskRef: `seed_${field}`,
        field,
        resolutionVersion: 1,
        resolutionState: "operationally_validated",
        currentClues: [],
        rejectedCandidateRefs: [],
        candidates: [],
        selectedCandidateRef: null,
        locationRef: field,
        locationKind: "address",
        resolvedLocation,
        pickupPlan: null,
        operationalStatus: "eligible",
        expiresAt: new Date(Date.now() + 300_000).toISOString(),
        createdAt: now,
        updatedAt: now,
      };
    },
    listApplicationEvents: async () => events,
    appendApplicationEvent: async (...args: Parameters<typeof appendEvent>) => {
      const event = await appendEvent(...args);
      events.push(event);
      return event;
    },
    createOrGetTaskIntent: async (input: VoiceIntentRecord) => {
      const intentId = "intent_" + input.operationRef;
      if (!intents.has(intentId))
        intents.set(intentId, {
          ...input,
          intentId,
          boundOrderId: null,
          status: input.effect === "create_booking" ? "drafting" : "collecting",
          currentDraftVersion: 0,
        });
      return intents.get(intentId);
    },
    createProposal: async (input: VoiceProposalRecord) => {
      if (!proposals.has(input.proposalRef))
        proposals.set(
          input.proposalRef,
          structuredClone({
            ...input,
            proposalId: "id_" + input.proposalRef,
            status: "prepared",
          }),
        );
      return proposals.get(input.proposalRef);
    },
    findIntentByOperationRef: async (sessionId: string, ref: string) =>
      [...intents.values()].find(
        (i) => i.voiceSessionId === sessionId && i.operationRef === ref,
      ) ?? null,
    findIntentById: async (id: string) => intents.get(id) ?? null,
    findProposalByRef: async (ref: string) => proposals.get(ref) ?? null,
    updateProposalStatus: async (id: string, status: string) => {
      for (const p of proposals.values())
        if (p.proposalId === id) p.status = status;
    },
    bindIntentResource: async (input: VoiceIntentRecord) =>
      Object.assign(intents.get(input.intentId)!, input),
    listSessionIntents: async () => [...intents.values()],
    findReceiptByActionKey: async (
      _brand: string,
      _call: string,
      intent: string,
    ) => (access.receipt?.intentId === intent ? access.receipt : null),
    listCallResourceLinks: async () => access.links,
    upsertCallResourceLink: async (link: Record<string, unknown>) => {
      const existing = access.links.find(
        (item) => item.resourceRef === link.resourceRef,
      );
      if (existing) existing.intentId ??= link.intentId;
      else access.links.push(link);
    },
    listActiveIdentityGrants: async (
      sessionId: string,
      purpose: string,
      executor?: unknown,
    ) => {
      access.reads.push(executor === tx);
      return access.active
        ? [
            {
              voiceSessionId: sessionId,
              purpose,
              grantRef: access.grantRef,
              allowedResourceRefs: ["original", "other"],
              revokedAt: null,
              expiresAt: new Date(Date.now() + 600_000).toISOString(),
            },
          ]
        : [];
    },
  });
  const products = new ServiceProductService(new AuditNotificationService());
  const vehicleEligibility = new VehicleEligibilityService(
    {} as never,
    undefined,
    undefined,
    products,
  );
  function updateMatrix(
    edit: (
      item: ReturnType<typeof vehicleEligibility.listMatrix>[number],
    ) => void,
  ) {
    const items = vehicleEligibility.listMatrix();
    items.forEach(edit);
    vehicleEligibility.updateMatrix(
      { items },
      { actorId: "operator", actorType: "platform_admin", tenantId: null },
    );
  }
  function offerReservation() {
    updateMatrix((item) => {
      if (item.supportedProducts.includes("taxi_realtime"))
        item.supportedProducts.push("taxi_reservation");
    });
    products.createServiceProduct({
      serviceProductType: "taxi_reservation",
      displayName: "Taxi Reservation",
      timing: "reservation",
      defaultBillingMode: "meter",
      active: true,
    });
    products.upsertRuntimeProfilePolicy({
      runtimeProfileCode: "ordinary_taxi",
      serviceProductCode: "taxi_reservation",
      active: true,
      effectiveFrom: "2026-01-01T00:00:00Z",
    });
  }
  function setActive(active: boolean) {
    products.upsertRuntimeProfilePolicy({
      runtimeProfileCode: "ordinary_taxi",
      serviceProductCode: "taxi_realtime",
      active,
      effectiveFrom: "2026-01-01T00:00:00Z",
      effectiveUntil: null,
    });
  }
  setActive(true);
  const drafts = new VoiceBookingDraftService(
    repo,
    {} as never,
    new ServiceAreaService(),
    products,
  );
  const confirmation = new VoiceConfirmationService(repo, {} as never, drafts);
  const enqueue = vi.fn(async () => undefined);
  const locked = { override: {} };
  const cancel = vi.fn(
    async (
      _id: string,
      _reason: unknown,
      _request: unknown,
      options: { verifyAggregatePrecondition: (o: unknown) => void },
    ) => {
      options.verifyAggregatePrecondition({ ...order, ...locked.override });
      order.status = "cancelled";
      order.aggregateVersion++;
      return { order };
    },
  );
  const create = vi.fn(async (created: OwnedOrderRecord) => created);
  const caller = { phone: "0900000000" };
  const ownedMobility = {
    getOrderForRead: async (id: string) => ({ ...order, orderId: id }),
    cancelOwnedOrder: cancel,
    createVoiceOrder: create,
  };
  const matrixReads: string[] = [];
  const domain = {
    products,
    ownedMobility,
    ownedMobilityRepository: {
      findOrderForUpdate: async () => ({
        order: structuredClone(order),
        aggregateVersion: order.aggregateVersion,
      }),
      loadOrderCancellationForUpdate: async () => ({
        order: { ...order },
        assignment: null,
        task: null,
      }),
    },
    ...(withMatrix
      ? {
          vehicleEligibility,
          vehicleMatrix: {
            loadAll: async () => vehicleEligibility.listMatrix(),
          },
        }
      : {}),
  };
  const ports = new VoiceDomainToolPorts(
    {} as never,
    undefined,
    undefined,
    {
      repository: repo,
      drafts,
      confirmation,
      commands: { enqueue },
      sessionRepository: {
        findAssertedCallerPhone: async () => caller.phone,
      },
    } as never,
    undefined,
    undefined,
    domain as never,
  );
  let sequence = 0;
  const authorized = ["original", "other"];
  const speech = (source: string) => {
    const slot = slots.get(session.activeConfirmationId ?? "");
    if (!slot) return {};
    const providerResponseId = "response_" + source;
    const providerCallId = "call_" + source;
    return {
      providerResponseId,
      providerCallId,
      confirmationUtterance: {
        requestId: randomUUID(),
        providerResponseId,
        providerCallId,
        providerItemId: "item_" + source,
        sourceUtteranceRef: source,
        callerLegId: sid,
        confirmationId: String(slot.confirmation_id),
        startedAfterPlaybackSeq: Number(slot.armed_after_playback_seq),
        playbackGeneration: Number(slot.playback_generation),
        echoFiltered: true,
      },
    };
  };
  const run = (
    name: string,
    args: object,
    utterances = ["utt_call-session_1"],
    signal = new AbortController().signal,
  ) =>
    ports.executeToolCall(voiceAgentToolCallSchema.parse({ name, args }), {
      claims: {
        voiceSessionId: sid,
        resourceScopeId: scope.scopeId,
        routeProfileVersion: session.routeProfileVersion,
        leaseEpoch: session.leaseEpoch,
        servicePrincipalId: "voice",
      } as never,
      trustedContext: {
        voiceSessionId: sid,
        executionRef: "execution_" + ++sequence,
        sourceUtteranceRefs: utterances,
        leaseEpoch: session.leaseEpoch,
        inputEpoch: session.inputEpoch,
        resourceScopeId: scope.scopeId,
        routeProfileVersion: session.routeProfileVersion,
        sessionVersion: session.sessionVersion,
        ...(name === "respond_to_confirmation" ? speech(utterances[0]!) : {}),
        lastProcessedInputSequence: sequence,
        providerConnectionGeneration: 1,
      } as never,
      authorizedOrderIds: authorized,
      signal,
    });
  const change = async (changes: object = {}) => {
    const original = await run("get_booking", { booking_ref: "original" });
    return run("prepare_booking_change", {
      booking_ref: "original",
      task_ref: original.data.replacement_task_ref,
      changes: { passenger_count: 3, ...changes },
    });
  };
  const preview = (requestRef: unknown, overrides: object = {}) =>
    run("prepare_booking", {
      task_ref: requestRef,
      passenger_count: 3,
      product_preference: "taxi_realtime",
      timing: { mode: "on_demand" },
      pickup_location_ref: "pickup",
      dropoff_location_ref: "dropoff",
      ...overrides,
    });
  const cancellation = (taskRef?: unknown, booking_ref = "original") =>
    run("prepare_booking_cancellation", {
      booking_ref,
      task_ref: taskRef,
    });
  async function pair() {
    const request = await change({ timing: { mode: "on_demand" } });
    const replacement = await preview(request.data.task_ref);
    expect(replacement.outcome).toBe("ok");
    const removal = await cancellation(replacement.data.task_ref);
    expect(removal.outcome).toBe("ok");
    return {
      newRef: String(replacement.data.proposal_ref),
      oldRef: String(removal.data.proposal_ref),
    };
  }
  const present = (ref: string, sources?: string[]) =>
    run("present_confirmation", { proposal_ref: ref }, sources);
  async function arm(ref: string, sources?: string[], generation = 2) {
    const result = await present(ref, sources);
    expect(result.outcome).toBe("ok");
    expect(
      await confirmation.markProposalReadbackCompleted({
        voiceSessionId: sid,
        confirmationId: String(result.data.confirmation_id),
        playbackSequence: sequence,
        playbackGeneration: generation,
      }),
    ).toBe(true);
    return slots.get(String(result.data.confirmation_id))!;
  }
  const confirm = (ref: string, answer = "yes-cancel") =>
    run(
      "respond_to_confirmation",
      {
        proposal_ref: ref,
        decision: "confirm",
      },
      [
        answer === "request"
          ? "utt_call-session_1"
          : answer === "yes-cancel"
            ? "utt_call-session_2"
            : "utt_call-session_3",
      ],
    );
  return {
    tx,
    run,
    speech,
    access,
    ports,
    matrixReads,
    domain,
    ownedMobility,
    change,
    preview,
    cancellation,
    pair,
    present,
    arm,
    confirm,
    create,
    cancel,
    order,
    session,
    authorized,
    caller,
    locked,
    scope,
    setActive,
    products,
    offerReservation,
    pickup,
    dropoff,
    proposals,
    intents,
    commands,
    faults,
    killSwitch,
    registration,
    enqueue,
    repo,
    slots,
    confirmation,
    vehicleEligibility,
    updateMatrix,
    setLuggage,
    events,
  };
}
