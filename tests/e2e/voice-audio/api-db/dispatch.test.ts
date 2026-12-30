import { createHash, randomUUID } from "node:crypto";
import type {
  BookingQualification,
  BookingRequirements,
  VoiceResolvedLocation,
} from "@drts/contracts";
import type { Pool } from "pg";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { DatabaseService } from "../../../../apps/api/src/common/db";
import { computePayloadHash } from "../../../../apps/api/src/common/idempotency";
import { OwnedMobilityRepository } from "../../../../apps/api/src/modules/owned-mobility/owned-mobility.repository";
import { assertAutonomousServiceArea } from "../../../../apps/api/src/modules/service-area/autonomous-service-area";
import { ServiceAreaService } from "../../../../apps/api/src/modules/service-area/service-area.service";
import { VoiceBookingAuthorizationService } from "../../../../apps/api/src/modules/voice-booking/voice-booking-authorization.service";
import { VoiceBookingRepository } from "../../../../apps/api/src/modules/voice-booking/voice-booking.repository";
import type { VoiceAudioDatabaseRun } from "./postgres-run";
import {
  assertAwaitingFirstDispatch,
  assertDispatchRun,
  assertHangupReplay,
  bindVoiceAudioReadback,
} from "./readback";
import { recordingFixture } from "./recording-fixture";
import type { VoiceAudioFixture } from "./run-fixture";

const tenantId = randomUUID();
const fixture: VoiceAudioFixture = {
  runId: "run",
  tenantId,
  scopeId: tenantId,
  brandId: "brand",
  providerAccountId: "provider",
  dnis: "700000",
  lineBindingId: "line",
  routeProfileId: randomUUID(),
  routeProfileVersion: 1,
  queueId: "queue",
  serviceAreaId: "area",
  areaCode: "AUDIO_RUN",
  driverId: "driver",
  vehicleId: "vehicle",
  agentId: "agent",
  agentEndpoint: "endpoint",
  handoffQueueTarget: "ops-default-queue",
  pickup: { lat: 24.92, lng: 121.23 },
  dropoff: { lat: 24.921, lng: 121.231 },
};

const qualifiedAt = new Date().toISOString();
const validUntil = new Date(Date.now() + 120_000).toISOString();
function location(
  label: string,
  point: typeof fixture.pickup,
): VoiceResolvedLocation {
  return {
    rawText: label,
    selectedCandidateId: randomUUID(),
    entranceId: null,
    resolutionVersion: "v1",
    validUntil,
    address: {
      ...point,
      address: label,
      normalizedAddress: label,
      geocodeConfidence: "exact",
      resolvedAt: qualifiedAt,
      coordinateSource: "provider_candidate",
    },
  };
}
const journey = {
  pickupLocation: location("Synthetic pickup", fixture.pickup),
  dropoffLocation: location("Synthetic dropoff", fixture.dropoff),
  timing: { mode: "on_demand" },
};
const payload = { ...journey, passengerCount: 1, luggageCount: 0 };
const areas = new ServiceAreaService();
let confirmedQualification: BookingQualification;
beforeAll(async () => {
  const actor = { actorId: fixture.brandId, actorType: "system" as const };
  const { record } = await areas.createServiceArea(
    {
      areaCode: fixture.areaCode,
      displayName: "Synthetic",
      geometry: { type: "circle", center: fixture.pickup, radiusMeters: 1_000 },
      serviceProductTypes: ["taxi_realtime", "taxi_reservation"],
      // Cover the fixed leap-day reservation even when replayed after 2032.
      effectiveFrom: "2020-01-01T00:00:00Z",
    },
    actor,
  );
  await areas.publishServiceArea(record.serviceAreaId, {}, actor);
  confirmedQualification = qualify();
});

function qualify(
  pickup = payload.pickupLocation,
  dropoff = payload.dropoffLocation,
): BookingQualification {
  return {
    resourceScopeId: fixture.scopeId,
    scopeVersion: 1,
    runtimeProfileCode: "ordinary_taxi",
    serviceProductCode: "taxi_realtime",
    requestedAt: qualifiedAt,
    timeZone: "Asia/Taipei",
    timingMode: "on_demand",
    pickup: structuredClone(pickup),
    dropoff: structuredClone(dropoff),
    serviceArea: areas.evaluate({
      serviceProductType: "taxi_realtime",
      pickup: pickup.address,
      dropoff: dropoff.address,
      requestedAt: qualifiedAt,
    }),
    validatedAt: qualifiedAt,
    validUntil,
  };
}

const input = {
  sessionId: "session",
  intentId: "intent",
  operationRef: "operation",
  proposalRef: "proposal",
  confirmationId: "confirmation",
  orderId: "order",
  expectOffer: true,
  presentation: {
    callId: "call",
    assertedCallerPhone: "synthetic",
    principalId: "voice-principal",
    playbackId: "playback",
    playbackSequence: 1,
    playbackGeneration: 1,
    sourceUtteranceRefs: ["utterance"],
    proposal: {
      proposalId: "proposal-id",
      taskRef: "task-ref",
      proposalVersion: 1,
      payload,
      policyVersion: "voice-audio-d1",
      payloadHash: createHash("sha256")
        .update(JSON.stringify(payload))
        .digest("hex"),
      readbackVersion: "v1",
      authoritativeReadback: "Synthetic booking",
    },
  },
};

// Only the PG client is replaced. Every observation goes through production
// session authorization, receipt resolution and loadOrderActionContext.
function booking({
  missingCommand = false,
  confirmedPayload = payload,
}: {
  missingCommand?: boolean;
  confirmedPayload?: typeof journey & Record<string, unknown>;
} = {}) {
  const now = new Date();
  const expires = new Date(now.getTime() + 60_000);
  const row = {
    created_at: now,
    updated_at: now,
    expires_at: expires,
    voice_session_id: input.sessionId,
    call_id: "call",
    resource_scope_id: fixture.scopeId,
    scope_id: fixture.scopeId,
    brand_id: fixture.brandId,
    provider_account_id: fixture.providerAccountId,
    line_binding_id: fixture.lineBindingId,
    route_profile_id: fixture.routeProfileId,
    route_profile_version: fixture.routeProfileVersion,
    action: "create_owned_order",
    effect: "create_booking",
    intent_id: input.intentId,
    task_ref: "task-ref",
    operation_ref: input.operationRef,
    proposal_id: "proposal-id",
    proposal_ref: input.proposalRef,
    proposal_version: 1,
    confirmation_id: input.confirmationId,
    command_id: "receipt",
    current_draft_version: 0,
    draft_version: 0,
    result_version: 1,
    bound_order_id: input.orderId,
    target_resource_ref: input.orderId,
    order_id: input.orderId,
  };
  const intent = { ...row, status: "committed" };
  const intents = [intent];
  const orderLinks = [
    {
      ...row,
      resource_type: "order",
      resource_ref: input.orderId,
      ownership_source: "receipt_bound",
      link_id: randomUUID(),
    },
  ];
  const recording = { linkedOrderId: input.orderId };
  const prepared = {
    ...input.presentation.proposal,
    payload: confirmedPayload,
    payloadHash: createHash("sha256")
      .update(JSON.stringify(confirmedPayload))
      .digest("hex"),
  };
  const presentation = { ...input.presentation, proposal: prepared };
  const proposal = {
    ...row,
    status: "consumed",
    payload: structuredClone(prepared.payload),
    policy_version: prepared.policyVersion,
    payload_hash: prepared.payloadHash,
    confirmation_purpose: "create_booking",
    readback_version: prepared.readbackVersion,
    authoritative_readback: prepared.authoritativeReadback,
  };
  const evidence = {
    proposalRef: input.proposalRef,
    proposalVersion: prepared.proposalVersion,
    effect: proposal.effect,
    readbackVersion: prepared.readbackVersion,
    authoritativeReadback: prepared.authoritativeReadback,
  };
  const confirmation = {
    ...row,
    action: proposal.effect,
    state: "consumed",
    decision: "confirm",
    confirmed_at: now,
    confirmation_method: "speech_llm",
    confirmation_purpose: proposal.confirmation_purpose,
    snapshot_hash: proposal.payload_hash,
    readback_playback_id: input.presentation.playbackId,
    armed_after_playback_seq: "1",
    playback_generation: 1,
    source_utterance_refs: ["utterance"],
    consumed_command_id: null,
    evidence,
  };
  const receipt = {
    ...row,
    status: "succeeded",
    // SHA-256 of the tool's ordered proposalRef, operationRef and intentId object.
    payload_hash:
      "ba8adf2c397134ce120106b4b6d1bafe9b318123334d91f7a19d031d423f5b46",
  };
  const receipts = [receipt];
  const operation = {
    ...row,
    receipt_status: receipt.status,
    intent_status: intent.status,
    receipt_updated_at: now,
  };
  const close = {
    voiceSessionId: input.sessionId,
    pbxCarrierLegId: "leg",
    recordingId: "recording",
    closeEvent: {
      source: "media_worker",
      sourceEventId: "source",
      occurredAt: now.toISOString(),
      sequence: 1,
      eventType: "call.ended",
      payload: { reason: "caller_hangup" },
    },
  } as const;
  const qualification = structuredClone(confirmedQualification);
  const caller = { callerPhone: input.presentation.assertedCallerPhone };
  const contact = { name: "Voice Caller", phone: caller.callerPhone };
  const requirements: BookingRequirements = {
    passengerCount: 1,
    luggageCount: 0,
    luggageSize: "standard",
    requiredCapabilities: [],
    bookerContact: { ...contact },
    passengerContact: { ...contact },
    driverContactRole: "passenger",
    validationReference: input.proposalRef,
    policyVersion: prepared.policyVersion,
  };
  const order = {
    orderId: input.orderId,
    callId: row.call_id,
    tenantId: null,
    voiceIntentId: input.intentId,
    customerConfirmationId: input.confirmationId,
    brandId: fixture.brandId,
    resourceScopeId: fixture.scopeId,
    bookingActor: {
      type: "voice_agent",
      voiceSessionId: input.sessionId,
      principalId: input.presentation.principalId,
    },
    status: "assigned",
    aggregateVersion: 2,
    recordingId: null as string | null,
    recordingEvidenceRef: undefined as string | undefined,
    complianceFlags: ["recording_pending"],
    bookingRequirements: requirements,
    passenger: { ...contact },
    luggageCount: 0,
    notes: null as string | null,
    dispatchSemantics: "realtime",
    createdAt: qualifiedAt,
    reservationWindowStart: null as string | null,
    reservationWindowEnd: null as string | null,
    timingMode: qualification.timingMode,
    runtimeProfileCode: qualification.runtimeProfileCode,
    serviceProductCode: qualification.serviceProductCode,
    pickup: structuredClone(qualification.pickup.address),
    dropoff: structuredClone(qualification.dropoff.address),
    bookingQualification: qualification,
  };
  const job = {
    orderId: input.orderId,
    dispatchJobId: "job",
    status: "assigned",
  };
  const link = {
    orderId: input.orderId,
    dispatchJobId: job.dispatchJobId,
    assignmentId: "assignment",
    taskId: "task",
    driverId: fixture.driverId,
    vehicleId: fixture.vehicleId,
    serviceProductCode: order.serviceProductCode,
    bookingQualification: qualification,
    bookingRequirements: order.bookingRequirements,
  };
  const assignment = {
    ...structuredClone(link),
    status: "assigned",
    acceptanceDeadline: expires.toISOString(),
  };
  const task = { ...structuredClone(link), status: "pending_acceptance" };
  const graph = {
    orders: [order],
    dispatchJobs: [job],
    dispatchAssignments: [assignment],
    driverTasks: [task],
    dispatchAttempts: [
      { orderId: input.orderId, dispatchJobId: job.dispatchJobId },
    ],
    dispatchTraceLogs: [{ orderId: input.orderId }],
    passengerDisclosureSnapshots: [] as { orderId: string }[],
  };
  const command = {
    record_id: "dispatch-command",
    scope: "dispatch:order:order:assign",
    idempotency_key: "order:order:request_dispatch",
    tenant_id: null,
    actor_id: null,
    request_path: "/owned-mobility/orders/order/dispatch",
    payload_hash: computePayloadHash({ mode: "auto" }),
    status: "completed",
    status_code: 200,
    response_body: { dispatchJobId: job.dispatchJobId, status: "matching" },
    created_at: now,
    updated_at: now,
  };
  const work = {
    work_id: "dispatch-work",
    command_id: receipt.command_id,
    voice_session_id: input.sessionId,
    dedupe_key: `${receipt.command_id}:request_dispatch`,
    payload_ref: receipt.command_id,
    status: "completed",
  };
  const workRows = [work];
  const orders = [order];
  // Model physical columns independently of the JSON returned by the
  // aggregate query. A broken key must also affect the repository lookup.
  type StoredColumns = Partial<
    Record<"assignment_id" | "dispatch_job_id" | "task_id" | "status", string>
  >;
  const columns: Record<"job" | "assignment" | "task", StoredColumns> = {
    job: {},
    assignment: {},
    task: {},
  };
  const taskRows = () =>
    graph.driverTasks.map((record) => ({
      record,
      task_id: record.taskId,
      assignment_id: record.assignmentId,
      dispatch_job_id: record.dispatchJobId,
      status: record.status,
      ...(record === task ? columns.task : {}),
    }));
  const taskReads: unknown[] = [];
  let taskReadOverride: typeof task | null | undefined;
  let inReadTransaction = false;
  let closed = false;
  const result = (value?: unknown) => ({
    rows: value ? [structuredClone(value)] : [],
  });
  async function query(sql: string, args: unknown[]) {
    if (sql === "SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY")
      inReadTransaction = true;
    if (/^(ROLLBACK|COMMIT)/.test(sql)) inReadTransaction = false;
    if (/^(BEGIN|SET TRANSACTION|ROLLBACK|COMMIT)/.test(sql)) return result();
    if (sql.includes("FROM ops.phase1_driver_tasks WHERE task_id = $1")) {
      const hit = taskRows().find((item) => item.task_id === args[0]);
      if (sql.includes("jsonb_build_object"))
        return result(hit && { record: graph });
      expect(inReadTransaction).toEqual(true);
      taskReads.push(args[0]);
      const record =
        taskReadOverride === undefined ? hit?.record : taskReadOverride;
      return result(record && { record });
    }
    if (
      sql.includes("FROM ops.phase1_dispatch_jobs") &&
      sql.includes("UNION ALL")
    ) {
      expect(inReadTransaction).toEqual(true);
      expect(args).toEqual([input.orderId]);
      return {
        rows: [
          ...graph.dispatchJobs.map((record) => ({
            kind: "job",
            record_id: record.dispatchJobId,
            dispatch_job_id: record.dispatchJobId,
            status: record.status,
            assignment_id: null,
            task_id: null,
            ...(record === job ? columns.job : {}),
          })),
          ...graph.dispatchAssignments.map((record) => ({
            kind: "assignment",
            record_id: record.assignmentId,
            dispatch_job_id: record.dispatchJobId,
            assignment_id: record.assignmentId,
            task_id: record.taskId,
            status: record.status,
            ...(record === assignment ? columns.assignment : {}),
          })),
          ...taskRows().map(({ record, ...keys }) => ({
            kind: "task",
            record_id: record.taskId,
            ...keys,
          })),
        ],
      };
    }
    if (sql.includes("FROM crm.phase1_call_sessions")) {
      expect(args).toEqual([input.sessionId]);
      return result({ record: caller });
    }
    if (sql.includes("FROM ops.idempotency_records")) {
      expect(args).toEqual([
        "dispatch:order:order:assign",
        "order:order:request_dispatch",
      ]);
      return result(!missingCommand && command);
    }
    if (sql.includes("FROM ops.phase1_owned_orders")) {
      if (sql.includes("WHERE customer_confirmation_id = $1")) {
        expect(inReadTransaction).toEqual(true);
        expect(args).toEqual([input.confirmationId]);
        return {
          rows: orders
            .filter((candidate) => candidate.customerConfirmationId === args[0])
            .map(({ orderId }) => ({ order_id: orderId })),
        };
      }
      // Authorization reads whom each order belongs to. Answer as for an intact
      // order, so that the readback has to find every damaged one itself.
      if (sql.includes("AS receipt_brand_id"))
        return {
          rows: (args[0] as string[]).map((orderId) => ({
            order_id: orderId,
            record: {
              tenantId: null,
              resourceScopeId: fixture.scopeId,
              brandId: fixture.brandId,
              operatingUnitId: null,
            },
            receipt_brand_id: null,
          })),
        };
      expect(args).toEqual([input.orderId]);
      return result({ record: graph });
    }
    if (sql.includes("LEFT JOIN voice.command_receipt")) {
      expect(args).toEqual([input.sessionId, input.operationRef]);
      return result(operation);
    }
    if (sql.includes("work_type = 'request_dispatch'")) {
      expect(args).toEqual([row.command_id]);
      return { rows: structuredClone(workRows) };
    }
    if (sql.includes("SELECT s.call_id, scope.brand_id")) {
      expect(inReadTransaction).toEqual(true);
      expect(args).toEqual([input.sessionId]);
      return {
        rows: [...intents]
          .sort((a, b) => a.created_at.getTime() - b.created_at.getTime())
          .flatMap((i) =>
            orderLinks.map((link) => ({
              call_id: row.call_id,
              brand_id: fixture.brandId,
              bound_order_id: i.bound_order_id,
              resource_type: link.resource_type,
              resource_ref: link.resource_ref,
            })),
          ),
      };
    }
    if (sql.includes("work_type = 'finalize_recording'"))
      return result(
        closed && {
          work_id: "work",
          dedupe_key: "finalize_recording:ai:session",
          status: "pending",
          payload_ref: JSON.stringify({
            voiceSessionId: input.sessionId,
            callId: row.call_id,
            brandId: fixture.brandId,
            linkedOrderId: recording.linkedOrderId,
            recordingId: close.recordingId,
            closedAt: close.closeEvent.occurredAt,
          }),
        },
      );
    switch (/FROM voice\.(\w+)/.exec(sql)?.[1]) {
      case "recording_continuation_event":
        expect(inReadTransaction).toEqual(true);
        expect(args).toEqual([input.sessionId]);
        return result();
      case "session_event":
        return result(
          closed && {
            event_id: "event",
            leg_id: close.pbxCarrierLegId,
            provider_account_id: fixture.providerAccountId,
            source: close.closeEvent.source,
            source_event_id: close.closeEvent.sourceEventId,
            event_type: close.closeEvent.eventType,
            sequence: "1",
            occurred_at: now,
            payload: close.closeEvent.payload,
          },
        );
      case "session":
        return result({
          ...row,
          dialog_state: closed ? "closed" : "collecting",
          media_state: closed ? "ended" : "active",
          recording_state: closed ? "finalizing" : "capturing",
          last_applied_control_sequence: closed ? 1 : 0,
          session_version: closed ? 5 : 4,
        });
      case "line_binding":
        return result({ ...row, dnis: fixture.dnis, enabled: true });
      case "resource_scope":
        return result({ ...row, status: "active" });
      case "intent":
        if (sql.includes("WHERE voice_session_id")) {
          expect(args).toEqual([input.sessionId]);
          return { rows: structuredClone(intents) };
        }
        return result(intent);
      case "proposal":
        return result(proposal);
      case "confirmation":
        return result(confirmation);
      case "command_receipt": {
        if (sql.includes("WHERE intent_id = $1")) {
          expect(args).toEqual([input.intentId]);
          return {
            rows: receipts
              .filter((candidate) => candidate.intent_id === args[0])
              .map(({ command_id }) => ({ command_id })),
          };
        }
        const matched = receipts.find(
          (candidate) => candidate.intent_id === args[2],
        );
        expect(args).toEqual([
          fixture.brandId,
          row.call_id,
          matched?.intent_id,
          row.action,
        ]);
        return result(matched);
      }
      case "call_resource_link":
        return { rows: structuredClone(orderLinks) };
      case "identity_grant":
        return result();
      default:
        throw new Error("Unexpected booking query");
    }
  }
  const pool = {
    connect: vi.fn().mockResolvedValue({ query, release: vi.fn() }),
  } as unknown as Pool;
  const run = {
    runId: fixture.runId,
    database: new DatabaseService(pool),
  } as VoiceAudioDatabaseRun;
  const { createdBooking } = bindVoiceAudioReadback(run, fixture);
  return {
    orders,
    intents,
    orderLinks,
    recording,
    storage: { row, query, close, order },
    database: run.database,
    columns,
    taskReads,
    overrideTaskRead: (value: typeof task | null) => {
      taskReadOverride = value;
    },
    intent,
    proposal,
    evidence,
    confirmation,
    receipt,
    receipts,
    operation,
    actor: order.bookingActor,
    caller,
    requirements: order.bookingRequirements,
    work,
    workRows,
    command,
    readInitial: (initialDispatchJobId = "job") =>
      createdBooking({
        ...input,
        presentation,
        initialDispatchJobId,
        ...(closed ? { close } : {}),
      }),
    graph,
    order,
    job,
    assignment,
    task,
    read: (expectOffer = true) =>
      createdBooking({
        ...input,
        presentation,
        expectOffer,
        ...(closed ? { close } : {}),
      }),
    hangup: () => {
      closed = true;
    },
    pending: () => {
      work.status = "pending";
      order.status = "created";
      order.aggregateVersion = 1;
      graph.dispatchJobs = [];
      graph.dispatchAssignments = [];
      graph.driverTasks = [];
      graph.dispatchAttempts = [];
      graph.dispatchTraceLogs = [];
    },
  };
}

describe("confirmed booking ownership (offline PG row boundary)", () => {
  it("links the consumed create_booking to the create_owned_order receipt with no tenant", async () => {
    const b = booking();
    expect(b.order.tenantId).toBeNull();
    const before = await b.readInitial();
    expect(before).toMatchObject({
      action: "create_owned_order",
      confirmationId: input.confirmationId,
      receiptId: b.receipt.command_id,
      proposalVersion: input.presentation.proposal.proposalVersion,
    });
    b.hangup();
    assertHangupReplay(before, await b.readInitial(), await b.readInitial());
  });

  it.each([
    ["intent", { status: "collecting" }],
    ["intent", { target_resource_ref: "other" }],
    ["proposal", { task_ref: "other" }],
    ["proposal", { policy_version: "other" }],
    ["proposal", { payload: { passengerCount: 2 } }],
    ["proposal", { confirmation_purpose: "change_booking" }],
    ["confirmation", { action: "cancel_booking" }],
    ["confirmation", { action: "create_owned_order" }],
    ["confirmation", { confirmation_method: "dtmf" }],
    ["confirmation", { confirmation_purpose: "cancel_booking" }],
    ["confirmation", { snapshot_hash: "b".repeat(64) }],
    ["confirmation", { evidence: null }],
    ["confirmation", { consumed_command_id: "other" }],
    ["confirmation", { readback_playback_id: "other" }],
    ["confirmation", { armed_after_playback_seq: null }],
    ["confirmation", { armed_after_playback_seq: "2" }],
    ["confirmation", { playback_generation: 2 }],
    ["confirmation", { source_utterance_refs: [] }],
    ["confirmation", { source_utterance_refs: ["other"] }],
    ["evidence", { proposalRef: "other" }],
    ["evidence", { proposalVersion: 2 }],
    ["evidence", { effect: "cancel_booking" }],
    ["evidence", { readbackVersion: "other" }],
    ["evidence", { authoritativeReadback: "other" }],
    ["order", { customerConfirmationId: "other" }],
    ["order", { brandId: "other" }],
    ["order", { resourceScopeId: "other" }],
    ["order", { bookingActor: null }],
    ["order", { tenantId: "other" }],
    ["requirements", { validationReference: "other" }],
    ["requirements", { policyVersion: "other" }],
    ["actor", { type: "passenger" }],
    ["actor", { voiceSessionId: "other" }],
    ["actor", { principalId: "other" }],
    ["receipt", { payload_hash: "other" }],
    ["operation", { task_ref: "other" }],
    ["operation", { effect: "cancel_booking" }],
    ["operation", { target_resource_type: "case" }],
  ] as const)(
    "rejects a changed %s %j on replay and before dispatch",
    async (node, change) => {
      const b = booking();
      await b.readInitial();
      b.hangup();
      await b.readInitial();
      Object.assign(b[node], change);
      await expect(b.readInitial()).rejects.toThrow(
        /confirmation|receipt|requirements|outside the run scope/,
      );
      const early = booking();
      early.pending();
      Object.assign(early[node], change);
      await expect(early.read(false)).rejects.toThrow(
        /confirmation|receipt|requirements|outside the run scope/,
      );
    },
  );

  it.each(["brand_id", "call_id"] as const)(
    "rejects another succeeded operation receipt with the same order and version but a different %s",
    async (field) => {
      const b = booking();
      b.hangup();
      await b.readInitial();
      b.operation[field] = "other";
      b.operation.command_id = "newer-command";
      await expect(b.readInitial()).rejects.toThrow("receipt");
    },
  );

  it("rejects a proposal and confirmation changed together after presentation", async () => {
    const b = booking();
    b.proposal.payload_hash = b.confirmation.snapshot_hash = "b".repeat(64);
    await expect(b.read()).rejects.toThrow("confirmation");
  });

  it("rejects a second receipt even when the operation projects the same intent action and timestamp", async () => {
    const b = booking();
    await b.readInitial();
    b.hangup();
    await b.readInitial();
    const second = {
      ...b.receipt,
      command_id: "second",
      action: "cancel_booking",
    };
    b.receipts.push(second);
    // The production join selects i.action and exposes no commandId in its view.
    b.operation.command_id = second.command_id;
    await expect(b.readInitial()).rejects.toThrow("receipt");
  });
});

describe("orders per confirmation (offline PG row boundary)", () => {
  async function addSecondBooking(
    b: ReturnType<typeof booking>,
    confirmationId: string,
  ) {
    const intentId = randomUUID();
    const orderId = "other-order";
    const operationRef = "other-operation";
    const proposalRef = "other-proposal";
    b.intents.unshift({
      ...b.intent,
      created_at: new Date(b.intent.created_at.getTime() + 1),
      intent_id: intentId,
      operation_ref: operationRef,
      task_ref: "other-task",
      bound_order_id: orderId,
      target_resource_ref: orderId,
    });
    b.orderLinks.push({
      ...b.orderLinks[0]!,
      link_id: randomUUID(),
      intent_id: intentId,
      resource_ref: orderId,
    });
    b.receipts.push({
      ...b.receipt,
      command_id: randomUUID(),
      intent_id: intentId,
      order_id: orderId,
      payload_hash: createHash("sha256")
        .update(JSON.stringify({ proposalRef, operationRef, intentId }))
        .digest("hex"),
    });
    b.orders.push({
      ...structuredClone(b.order),
      orderId,
      voiceIntentId: intentId,
      customerConfirmationId: confirmationId,
      bookingRequirements: {
        ...b.requirements,
        validationReference: proposalRef,
      },
    });
    const auth = new VoiceBookingAuthorizationService(
      new VoiceBookingRepository(b.database),
    );
    const ids = await b.database.withTransaction(() =>
      auth.listAuthorizedOrderIds(input.sessionId, fixture.scopeId),
    );
    expect(ids.sort()).toEqual([input.orderId, orderId].sort());
  }

  it("accepts a second authorized booking with its own confirmation throughout replay", async () => {
    const pending = booking();
    pending.pending();
    const first = await pending.read(false);
    await addSecondBooking(pending, randomUUID());
    expect(await pending.read(false)).toEqual(first);
    const b = booking();
    const before = await b.readInitial();
    b.hangup();
    const closed = await b.readInitial();
    await addSecondBooking(b, randomUUID());
    assertHangupReplay(before, closed, await b.readInitial());
  });

  it.each(["first", "second"])(
    "reads the %s booking against the call's first recording link",
    async (position) => {
      const b = booking();
      await addSecondBooking(b, randomUUID());
      if (position === "second") {
        b.intents[0]!.created_at = new Date(b.intent.created_at.getTime() - 1);
        b.recording.linkedOrderId = "other-order";
      }
      const before = await b.readInitial();
      b.hangup();
      assertHangupReplay(before, await b.readInitial(), await b.readInitial());
      b.recording.linkedOrderId =
        position === "first" ? "other-order" : input.orderId;
      await expect(b.readInitial()).rejects.toThrow("finalize_recording");
    },
  );

  it.each(["first call", "target call", "target intent", "missing target"])(
    "rejects an invalid recording link (%s) despite valid intent receipts",
    async (fault) => {
      const b = booking();
      await addSecondBooking(b, randomUUID());
      b.intents[0]!.created_at = new Date(b.intent.created_at.getTime() - 1);
      b.recording.linkedOrderId = "other-order";
      b.hangup();
      if (fault === "first call") b.orderLinks[1]!.call_id = "foreign";
      if (fault === "target call") b.orderLinks[0]!.call_id = "foreign";
      if (fault === "target intent") b.orderLinks[0]!.intent_id = randomUUID();
      if (fault === "missing target") b.orderLinks.shift();
      await expect(b.readInitial()).rejects.toThrow("recording link");
    },
  );

  it("rejects another authorized intent using the original confirmation on confirmation replay", async () => {
    const b = booking();
    b.pending();
    assertAwaitingFirstDispatch(await b.read(false));
    await addSecondBooking(b, input.confirmationId);
    await expect(b.read(false)).rejects.toThrow("one order");
  });

  it("rejects a second order for the confirmation on hangup replay", async () => {
    const b = booking();
    await b.readInitial();
    b.hangup();
    await b.readInitial();
    await addSecondBooking(b, input.confirmationId);
    await expect(b.readInitial()).rejects.toThrow("one order");
  });

  it.each(["missing", "replaced", "unlinked duplicate"] as const)(
    "rejects a confirmation link fault (%s) even if the original receipt and graph still match",
    async (fault) => {
      const b = booking();
      if (fault !== "unlinked duplicate") b.orders.length = 0;
      if (fault !== "missing")
        b.orders.push({
          ...b.order,
          orderId: "different-order",
          voiceIntentId: randomUUID(),
          callId: "different-call",
        });
      await expect(b.readInitial()).rejects.toThrow("one order");
    },
  );
});

describe("confirmed booking requirements (offline PG row boundary)", () => {
  it("accepts omitted fields with the creation defaults and keeps contacts out of snapshots", async () => {
    const b = booking({ confirmedPayload: journey });
    const before = await b.readInitial();
    expect(JSON.stringify(before)).not.toMatch(
      /synthetic|Voice Caller|Contact|phone/i,
    );
    b.hangup();
    assertHangupReplay(before, await b.readInitial(), await b.readInitial());
  });

  it("preserves explicit counts, standard luggage and passenger instructions through replay", async () => {
    const counts = { passengerCount: 3, luggageCount: 2 };
    const b = booking({
      confirmedPayload: {
        ...journey,
        ...counts,
        luggageSize: "standard",
        requiredCapabilities: [],
        passengerInstructions: "Synthetic instruction",
      },
    });
    for (const record of [b.order, b.assignment, b.task])
      Object.assign(record.bookingRequirements, counts);
    b.order.luggageCount = counts.luggageCount;
    b.order.notes = "Synthetic instruction";
    const before = await b.readInitial();
    b.hangup();
    assertHangupReplay(before, await b.readInitial(), await b.readInitial());
  });

  it("refuses a supported change from one to three passengers on confirmation replay", async () => {
    const b = booking();
    b.pending();
    assertAwaitingFirstDispatch(await b.read(false));
    b.requirements.passengerCount = 3;
    await expect(b.read(false)).rejects.toThrow("requirements");
  });

  it.each([
    { passengerCount: 3 },
    { luggageCount: 2 },
    { driverContactRole: "booker" },
  ])("rejects coordinated replacement of %j after hangup", async (change) => {
    const b = booking();
    await b.readInitial();
    b.hangup();
    await b.readInitial();
    for (const record of [b.order, b.assignment, b.task])
      Object.assign(record.bookingRequirements, change);
    if (change.luggageCount) b.order.luggageCount = change.luggageCount;
    await expect(b.readInitial()).rejects.toThrow("requirements");
  });

  it.each([
    { passengerCount: 5 },
    { luggageSize: "oversized" },
    { requiredCapabilities: ["wheelchair"] },
    { requiredCapabilities: ["child_seat"] },
  ])(
    "applies product eligibility even when all records agree on %j",
    async (change) => {
      const b = booking({ confirmedPayload: { ...payload, ...change } });
      for (const record of [b.order, b.assignment, b.task])
        Object.assign(record.bookingRequirements, change);
      await expect(b.readInitial()).rejects.toMatchObject({
        code: "BOOKING_REQUIREMENTS_UNSUPPORTED",
      });
    },
  );

  it.each([
    { luggageSize: undefined },
    { requiredCapabilities: null },
    { passengerCount: 1.5 },
    { luggageCount: -1 },
    { bookerContact: null },
  ])(
    "rejects invalid stored requirements %j before dispatch",
    async (change) => {
      const b = booking();
      b.pending();
      Object.assign(b.requirements, change);
      await expect(b.read(false)).rejects.toMatchObject({
        code: "BOOKING_REQUIREMENTS_INVALID",
      });
    },
  );

  it.each([{ luggageCount: 1 }, { notes: "replacement" }, { passenger: null }])(
    "checks the order projection independently on replay %j",
    async (change) => {
      const b = booking();
      b.hangup();
      await b.readInitial();
      Object.assign(b.order, change);
      await expect(b.readInitial()).rejects.toThrow("requirements");
    },
  );

  it.each([
    { luggageSize: "oversized" },
    { requiredCapabilities: ["wheelchair"] },
    { luggageCount: 2 },
  ])(
    "rejects a confirmed requirement dropped before dispatch %j",
    async (change) => {
      const b = booking({ confirmedPayload: { ...payload, ...change } });
      b.pending();
      await expect(b.read(false)).rejects.toThrow("requirements");
    },
  );

  it("uses pickup notes only when passenger instructions are absent", async () => {
    const pickupNotes = "Synthetic pickup note";
    const b = booking({ confirmedPayload: { ...payload, pickupNotes } });
    b.order.notes = pickupNotes;
    expect(JSON.stringify(await b.readInitial())).not.toContain(pickupNotes);
    const other = booking({
      confirmedPayload: {
        ...payload,
        pickupNotes,
        passengerInstructions: "different",
      },
    });
    other.order.notes = pickupNotes;
    await expect(other.readInitial()).rejects.toThrow("requirements");
  });

  it.each([false, true])(
    "rejects replaced contacts across the dispatch, caller also replaced = %s",
    async (replaceCaller) => {
      const b = booking();
      await b.readInitial();
      b.hangup();
      await b.readInitial();
      if (replaceCaller) b.caller.callerPhone = "replacement";
      for (const record of [b.order, b.assignment, b.task]) {
        record.bookingRequirements.bookerContact.phone = "replacement";
        record.bookingRequirements.passengerContact.phone = "replacement";
      }
      b.order.passenger.phone = "replacement";
      await expect(b.readInitial()).rejects.toThrow(
        /^Booking requirements differ from confirmed booking$/,
      );
    },
  );

  it("requires the asserted caller even if the booking records agree", async () => {
    const b = booking();
    b.caller.callerPhone = "unknown";
    await expect(b.read(false)).rejects.toThrow("requirements");
  });

  it.each(["assignment", "task"] as const)(
    "rejects an altered luggage count on the active %s alone",
    async (node) => {
      const b = booking();
      b[node].bookingRequirements.luggageCount++;
      await expect(b.readInitial()).rejects.toThrow("differs from the order");
    },
  );
});

describe("confirmed pickup time (offline PG row boundary)", () => {
  const pickup = "2032-03-01T00:15+08:00";
  const start = "2032-02-29T16:15:00.000Z";
  const end = "2032-02-29T16:45:00.000Z";
  const shifted = {
    reservationWindowStart: "2032-03-01T00:15:00Z",
    reservationWindowEnd: "2032-03-01T00:45:00Z",
  };

  function scheduled(pickup_at = pickup) {
    const timing = { mode: "scheduled", pickup_at, time_zone: "Asia/Taipei" };
    const b = booking({ confirmedPayload: { ...payload, timing } });
    b.pending();
    b.order.dispatchSemantics = "reservation";
    b.order.serviceProductCode = "taxi_reservation";
    b.order.timingMode = "scheduled";
    b.order.reservationWindowStart = start;
    b.order.reservationWindowEnd = end;
    b.order.bookingQualification = {
      ...b.order.bookingQualification,
      serviceProductCode: "taxi_reservation",
      timingMode: "scheduled",
      requestedAt: start,
      serviceArea: areas.evaluate({
        serviceProductType: "taxi_reservation",
        pickup: b.order.pickup,
        dropoff: b.order.dropoff,
        requestedAt: start,
      }),
    };
    return b;
  }

  it.each([pickup, start, "2032-02-29T11:15:00-0500"])(
    "replays the same scheduled instant %s after pickup without reapplying creation limits",
    async (value) => {
      const b = scheduled(value);
      const before = await b.read(false);
      const clock = vi.spyOn(Date, "now").mockReturnValue(Date.parse(end));
      try {
        b.order.reservationWindowStart = pickup;
        b.order.reservationWindowEnd = "2032-03-01T00:45:00+08:00";
        expect(await b.read(false)).toEqual(before);
        b.hangup();
        const closed = await b.read(false);
        b.order.bookingQualification.requestedAt = pickup;
        assertHangupReplay(before, closed, await b.read(false));
      } finally {
        clock.mockRestore();
      }
    },
  );

  it.each([
    ["start", { reservationWindowStart: end }, start],
    ["end", { reservationWindowEnd: start }, start],
    ["missing start", { reservationWindowStart: null }, start],
    ["missing end", { reservationWindowEnd: null }, start],
    ["no offset", { reservationWindowStart: "2032-02-29T16:15:00" }, start],
    [
      "invalid date",
      { reservationWindowEnd: "2032-02-30T00:45:00+08:00" },
      start,
    ],
    ["eight-hour shift", shifted, start],
    ["requested time", {}, shifted.reservationWindowStart],
    ["window and requested time", shifted, shifted.reservationWindowStart],
  ] as const)(
    "rejects changed scheduled %s on confirmation and hangup replay",
    async (_, window, requestedAt) => {
      const b = scheduled();
      const original = structuredClone(b.order);
      const alter = () => {
        Object.assign(b.order, window);
        b.order.bookingQualification.requestedAt = requestedAt;
      };
      await b.read(false);
      alter();
      await expect(b.read(false)).rejects.toThrow("timing");
      Object.assign(b.order, original);
      b.hangup();
      await b.read(false);
      alter();
      await expect(b.read(false)).rejects.toThrow("timing");
    },
  );

  it.each(["2032-02-29T16:15:00", "2032-02-30T16:15:00Z", "invalid"])(
    "refuses an invalid confirmed pickup %s",
    async (value) => {
      await expect(scheduled(value).read(false)).rejects.toThrow("timing");
    },
  );

  it.each([
    { reservationWindowStart: start },
    { reservationWindowEnd: end },
    shifted,
  ])(
    "rejects an on-demand reservation window %j before dispatch and after hangup",
    async (window) => {
      const b = booking();
      await b.readInitial();
      b.hangup();
      await b.readInitial();
      Object.assign(b.order, window);
      await expect(b.readInitial()).rejects.toThrow("timing");
      const queued = booking();
      queued.pending();
      await queued.read(false);
      Object.assign(queued.order, window);
      await expect(queued.read(false)).rejects.toThrow("timing");
    },
  );

  it("rejects a changed on-demand request time even when both dispatch copies agree", async () => {
    const b = booking();
    for (const target of [b.order, b.assignment, b.task])
      target.bookingQualification.requestedAt = start;
    await expect(b.readInitial()).rejects.toThrow("timing");
  });

  it.each(["assignment", "task"] as const)(
    "compares the current %s request by instant while preserving other qualification fields",
    async (node) => {
      const b = booking();
      const before = await b.readInitial();
      b.hangup();
      const closed = await b.readInitial();
      b[node].bookingQualification.requestedAt = qualifiedAt.replace(
        "Z",
        "+00:00",
      );
      assertHangupReplay(before, closed, await b.readInitial());
      b[node].bookingQualification.requestedAt = new Date(
        Date.parse(qualifiedAt) + 1,
      ).toISOString();
      await expect(b.readInitial()).rejects.toThrow("qualification");
    },
  );

  it.each(["createdAt", "validatedAt"] as const)(
    "rejects a different on-demand %s before dispatch",
    async (field) => {
      const b = booking();
      b.pending();
      if (field === "createdAt") b.order.createdAt = end;
      else b.order.bookingQualification.validatedAt = end;
      await expect(b.read(false)).rejects.toThrow("timing");
    },
  );
});

describe("confirmed locations and service area (offline PG row boundary)", () => {
  const outside = location("Synthetic outside", { lat: 24.93, lng: 121.18 });

  it.each(["order", "order and qualification", "assignment", "task"] as const)(
    "rejects a replacement outside dropoff on the %s after closure",
    async (node) => {
      const b = booking();
      const before = await b.readInitial();
      b.hangup();
      const closed = await b.readInitial();
      assertHangupReplay(before, closed, await b.readInitial());
      const changed = qualify(payload.pickupLocation, outside);
      expect(changed.serviceArea).toMatchObject({
        decision: "not_serviceable",
        serviceAreaCodes: [fixture.areaCode],
        stops: [{ decision: "serviceable" }, { decision: "not_serviceable" }],
      });
      expect(() => assertAutonomousServiceArea(changed.serviceArea)).toThrow();
      if (node === "order" || node === "order and qualification") {
        b.order.dropoff = outside.address;
        if (node === "order and qualification")
          b.order.bookingQualification = changed;
      } else {
        b[node].bookingQualification = changed;
      }
      await expect(b.readInitial()).rejects.toThrow(
        /qualification|service area/,
      );
    },
  );

  it.each(["pickup", "dropoff"] as const)(
    "rejects a different in-area %s even when the whole dispatch agrees",
    async (kind) => {
      const b = booking();
      const point = location("Replacement", { lat: 24.922, lng: 121.232 });
      const changed =
        kind === "pickup"
          ? qualify(point)
          : qualify(payload.pickupLocation, point);
      assertAutonomousServiceArea(changed.serviceArea);
      b.order[kind] = point.address;
      for (const target of [b.order, b.task, b.assignment]) {
        target.bookingQualification = structuredClone(changed);
      }
      await expect(b.readInitial()).rejects.toThrow(
        /qualification|service area/,
      );
      b.pending();
      await expect(b.read(false)).rejects.toThrow(/qualification|service area/);
    },
  );

  it.each(["overall", "pickup", "dropoff"] as const)(
    "checks the formal autonomous service area decision for %s before dispatch",
    async (kind) => {
      const b = booking();
      b.pending();
      const area = b.order.bookingQualification.serviceArea;
      const target =
        kind === "overall"
          ? area
          : area.stops.find((stop) => stop.kind === kind)!;
      target.decision =
        kind === "dropoff" ? "not_serviceable" : "manual_review";
      await expect(b.read(false)).rejects.toMatchObject({
        code: "VOICE_SERVICE_AREA_REVIEW_REQUIRED",
      });
    },
  );

  it.each([
    ["overall area", { serviceAreaCodes: ["other"] }],
    ["service product", { serviceProductType: "taxi_reservation" }],
    ["missing dropoff", { stops: [{}] }],
  ])("rejects changed %s before dispatch", async (_, change) => {
    const b = booking();
    b.pending();
    Object.assign(b.order.bookingQualification.serviceArea, change);
    await expect(b.read(false)).rejects.toThrow("service area");
  });

  it.each([
    [0, { serviceAreaCodes: ["other"] }],
    [1, { serviceAreaCodes: [] }],
    [1, { location: fixture.pickup }],
    [1, { kind: "pickup" }],
  ] as const)("rejects a mismatched stop %i with %j", async (index, change) => {
    const b = booking();
    b.pending();
    Object.assign(
      b.order.bookingQualification.serviceArea.stops[index]!,
      change,
    );
    await expect(b.read(false)).rejects.toThrow("service area");
  });

  it.each([
    ["pickup", { selectedCandidateId: "other" }],
    ["dropoff", { entranceId: "other" }],
  ] as const)(
    "rejects another %s resolution at identical coordinates",
    async (kind, change) => {
      const b = booking();
      b.pending();
      Object.assign(b.order.bookingQualification[kind], change);
      await expect(b.read(false)).rejects.toThrow("qualification");
    },
  );

  it.each(["assignment", "task"] as const)(
    "checks the product and requirements copied to the current %s",
    async (node) => {
      const b = booking();
      b[node].serviceProductCode = "taxi_reservation";
      await expect(b.readInitial()).rejects.toThrow("qualification");
      b[node].serviceProductCode = b.order.serviceProductCode;
      b[node].bookingRequirements.validationReference = "other";
      await expect(b.readInitial()).rejects.toThrow("qualification");
    },
  );

  it.each(["assignment", "task"] as const)(
    "rejects a different or missing qualification on the current %s, including recovery",
    async (node) => {
      const b = booking();
      b[node].bookingQualification.resourceScopeId = "other";
      await expect(b.read(false)).rejects.toThrow("qualification");
      Reflect.deleteProperty(b[node], "bookingQualification");
      await expect(b.readInitial()).rejects.toThrow("qualification");
    },
  );

  it("detects a coordinated qualification replacement without exposing locations", async () => {
    const b = booking();
    const before = await b.readInitial();
    expect(JSON.stringify(before)).not.toContain(
      payload.pickupLocation.selectedCandidateId,
    );
    b.hangup();
    const closed = await b.readInitial();
    for (const target of [b.order, b.assignment, b.task]) {
      target.bookingQualification.serviceArea.evaluatedAt = new Date(
        0,
      ).toISOString();
    }
    const after = await b.readInitial();
    expect(() => assertHangupReplay(before, closed, after)).toThrow(
      "changed the committed booking",
    );
  });
});

describe("physical dispatch keys (offline PG row boundary)", () => {
  it("requires the task to be readable by the driver's key on every read", async () => {
    const b = booking();
    const before = await b.readInitial();
    b.hangup();
    assertHangupReplay(before, await b.readInitial(), await b.readInitial());
    expect(b.taskReads).toEqual(Array(3).fill(b.task.taskId));
  });

  it("rejects a changed task primary key even when the order graph is identical", async () => {
    const b = booking();
    const repo = new OwnedMobilityRepository(b.database);
    const taskId = b.task.taskId;
    const byTask = () =>
      b.database.withTransaction(async (tx) => {
        await tx.query(
          "SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY",
        );
        return [
          await repo.findDriverTaskForRead(taskId),
          await repo.loadOrderActionContext({ taskId }),
        ];
      });
    expect(await byTask()).toEqual([b.task, b.graph]);
    b.columns.task.task_id = "different-key";
    expect(await byTask()).toEqual([null, null]);
    await expect(b.readInitial()).rejects.toThrow("dispatch key");
  });

  it.each([
    ["job", "dispatch_job_id"],
    ["job", "status"],
    ["assignment", "assignment_id"],
    ["assignment", "task_id"],
    ["assignment", "dispatch_job_id"],
    ["assignment", "status"],
    ["task", "task_id"],
    ["task", "assignment_id"],
    ["task", "dispatch_job_id"],
    ["task", "status"],
  ] as const)(
    "rejects a changed %s.%s with intact JSON at first offer and on replay",
    async (node, column) => {
      const b = booking();
      const change = { [column]: "other" };
      Object.assign(b.columns[node], change);
      await expect(b.readInitial()).rejects.toThrow("dispatch key");
      Reflect.deleteProperty(b.columns[node], column);
      await b.readInitial();
      b.hangup();
      await b.readInitial();
      Object.assign(b.columns[node], change);
      await expect(b.readInitial()).rejects.toThrow("dispatch key");
      await expect(b.read(false)).rejects.toThrow("dispatch key");
    },
  );

  it.each(["missing", "different"])(
    "rejects a %s task returned by the driver lookup",
    async (condition) => {
      const b = booking();
      b.overrideTaskRead(
        condition === "missing" ? null : { ...b.task, driverId: "different" },
      );
      await expect(b.readInitial()).rejects.toThrow("driver task lookup");
    },
  );
});

describe("booking dispatch readback (offline PG row boundary)", () => {
  it("allows the authorized booking before dispatch with no offer yet", async () => {
    const { pending, read } = booking();
    pending();
    await expect(read(false)).resolves.toMatchObject({
      dispatchWorkStatus: "pending",
      offers: [],
    });
    await expect(read()).rejects.toThrow("has not completed");
  });

  it("preserves a live offer through both closed reads alongside a historical failure", async () => {
    const { graph, job, assignment, task, read, hangup, taskReads, columns } =
      booking();
    const history = {
      dispatchJobId: "previous",
      assignmentId: "old-assignment",
      taskId: "old-task",
    };
    graph.dispatchJobs.unshift({
      ...job,
      dispatchJobId: history.dispatchJobId,
      status: "failed",
    });
    graph.dispatchAssignments.unshift({
      ...assignment,
      ...history,
      status: "cancelled",
      bookingQualification: {
        ...assignment.bookingQualification,
        scopeVersion: 0,
      },
      bookingRequirements: {
        ...assignment.bookingRequirements,
        passengerCount: 2,
      },
      acceptanceDeadline: new Date(0).toISOString(),
    });
    graph.driverTasks.unshift({
      ...task,
      ...history,
      status: "cancelled",
      bookingRequirements: { ...task.bookingRequirements, passengerCount: 2 },
    });
    const before = await read();
    expect(taskReads).toEqual([history.taskId, task.taskId]);
    hangup();
    assertHangupReplay(before, await read(), await read());
    columns.assignment.task_id = history.taskId;
    await expect(read()).rejects.toThrow("dispatch key");
  });

  it.each(["order", "job", "assignment", "task"] as const)(
    "rejects a foreign %s record after hangup and without an offer requirement",
    async (node) => {
      const snapshot = booking();
      await snapshot.read();
      snapshot.hangup();
      await snapshot.read();
      snapshot[node].orderId = "other";
      await expect(snapshot.read()).rejects.toThrow("order");
      await expect(snapshot.read(false)).rejects.toThrow("order");
    },
  );

  it.each([
    "dispatchAttempts",
    "dispatchTraceLogs",
    "passengerDisclosureSnapshots",
  ] as const)(
    "checks ownership even for unprojected %s",
    async (collection) => {
      const { graph, read } = booking();
      const foreign = { orderId: "other", dispatchJobId: "job" };
      graph[collection] = [foreign];
      await expect(read(false)).rejects.toThrow("authorized order");
    },
  );

  it.each([
    { assignmentId: "foreign" },
    { dispatchJobId: "foreign" },
    { driverId: "foreign" },
    { vehicleId: "foreign" },
  ])("rejects a task with broken links or supply %j", async (change) => {
    const { task, read } = booking();
    Object.assign(task, change);
    await expect(read()).rejects.toThrow("supply pair");
  });

  it("rejects a duplicate job identity even with a valid offer", async () => {
    const { job, graph, read } = booking();
    graph.dispatchJobs.push({ ...job, status: "failed" });
    await expect(read()).rejects.toThrow("broken links");
  });

  it.each([
    ["job", "failed"],
    ["order", "cancelled"],
    ["assignment", "accepted"],
    ["task", "accepted"],
  ] as const)("rejects an offer with %s status %s", async (node, status) => {
    const snapshot = booking();
    snapshot[node].status = status;
    await expect(snapshot.read()).rejects.toThrow("offer");
  });

  it("does not borrow the status of an unrelated assigned job", async () => {
    const { graph, job, read } = booking();
    graph.dispatchJobs.push({ ...job, dispatchJobId: "other-job" });
    job.status = "failed";
    await expect(read()).rejects.toThrow("offer");
  });

  it("accepts a valid leap day and an explicit timezone offset", async () => {
    const { assignment, read } = booking();
    assignment.acceptanceDeadline = "2096-02-29T00:30:00+08:00";
    await expect(read()).resolves.toMatchObject({ orderStatus: "assigned" });
  });

  it.each([
    "invalid",
    "",
    "2099",
    "2099-02-30T00:00:00.000Z",
    "2099-12-13T12:30:00",
    new Date(0).toISOString(),
  ])("rejects an invalid or expired deadline %j", async (deadline) => {
    const { assignment, read } = booking();
    assignment.acceptanceDeadline = deadline;
    await expect(read()).rejects.toThrow("offer");
  });

  it("rechecks expiration at the exact deadline after closure", async () => {
    const { assignment, read, hangup } = booking();
    await read();
    hangup();
    const clock = vi
      .spyOn(Date, "now")
      .mockReturnValue(Date.parse(assignment.acceptanceDeadline));
    try {
      await expect(read()).rejects.toThrow("offer");
    } finally {
      clock.mockRestore();
    }
  });
});

describe("request_dispatch work (offline PG row boundary)", () => {
  function runnerResult(b: ReturnType<typeof booking>) {
    return {
      workId: b.work.work_id,
      workType: "request_dispatch",
      commandId: b.receipt.command_id,
      success: true,
      result: {
        status: "offered",
        orderId: b.order.orderId,
        round: 1,
        dispatchJobId: b.job.dispatchJobId,
        assignmentId: b.assignment.assignmentId,
        taskId: b.task.taskId,
        acceptanceDeadline: b.assignment.acceptanceDeadline,
        driverId: fixture.driverId,
        vehicleId: fixture.vehicleId,
      },
    };
  }

  async function dispatch() {
    const queued = booking();
    queued.pending();
    const pending = await queued.read(false);
    const b = booking();
    const runner = runnerResult(b);
    const offered = await b.readInitial();
    return { pending, runner, offered, b };
  }

  it("tracks one work ID from pending through the runner, offer and both closes", async () => {
    const { pending, runner, offered, b } = await dispatch();
    assertAwaitingFirstDispatch(pending);
    expect(pending.dispatchWorkId).toBe(runner.workId);
    expect(offered.dispatchWorkId).toBe(runner.workId);
    expect(offered.dispatchCommandId).toBe(b.command.record_id);
    assertDispatchRun(pending, runner, offered);
    b.hangup();
    assertHangupReplay(offered, await b.readInitial(), await b.readInitial());
  });

  it.each([1, 2, 3])(
    "checks the order version from pending v2 to first offer v%i with receipt v1",
    async (version) => {
      const queued = booking();
      queued.pending();
      queued.order.aggregateVersion = 2;
      const pending = await queued.read(false);
      assertAwaitingFirstDispatch(pending);
      const replay = await queued.read(false);
      expect(replay).toEqual(pending);
      const b = booking();
      b.order.aggregateVersion = version;
      const offered = await b.readInitial();
      expect(offered.receiptVersion).toBe(1);
      const check = () => assertDispatchRun(replay, runnerResult(b), offered);
      if (version === 1) {
        expect(check).toThrow("version");
        return;
      }
      check();
      b.hangup();
      assertHangupReplay(offered, await b.readInitial(), await b.readInitial());
    },
  );

  it("rejects an order version rollback during recovery of the same offer", async () => {
    const b = booking();
    b.work.status = "pending";
    const pending = await b.read(false);
    b.work.status = "completed";
    b.order.aggregateVersion = 1;
    const recovered = await b.read();
    expect(() =>
      assertDispatchRun(pending, runnerResult(b), recovered),
    ).toThrow("version");
  });

  it.each(["2", 1.5, 0])(
    "rejects an invalid stored order version %j",
    async (aggregateVersion) => {
      const b = booking();
      Object.assign(b.order, { aggregateVersion });
      await expect(b.readInitial()).rejects.toThrow("version");
    },
  );

  it("rejects a version below a newer receipt before dispatch", async () => {
    const b = booking();
    b.pending();
    b.receipt.result_version = b.operation.result_version = 2;
    await expect(b.read(false)).rejects.toThrow("version");
  });

  it.each(["leased", "completed"])(
    "checks for pending work again after confirmation replay (%s)",
    async (status) => {
      const b = booking();
      b.pending();
      assertAwaitingFirstDispatch(await b.read(false));
      b.work.status = status;
      const replay = await b.read(false);
      expect(() => assertAwaitingFirstDispatch(replay)).toThrow(
        "first dispatch",
      );
    },
  );

  it("allows history in readback but requires exactly one new result from the first runner", async () => {
    const { pending, runner, b } = await dispatch();
    b.graph.dispatchJobs.push({
      ...b.job,
      dispatchJobId: "other",
      status: "failed",
    });
    const offered = await b.readInitial();
    expect(() => assertDispatchRun(pending, runner, offered)).toThrow(
      "one new offer",
    );
  });

  it("allows recovery of a pending work item with an existing offer but rejects it as a first dispatch", async () => {
    const b = booking();
    b.work.status = "pending";
    const pending = await b.read(false);
    const replay = await b.read(false);
    expect(replay).toEqual(pending);
    expect(() => assertAwaitingFirstDispatch(pending)).toThrow(
      "first dispatch",
    );
    expect(() => assertAwaitingFirstDispatch(replay)).toThrow("first dispatch");
    b.work.status = "completed";
    const runner = runnerResult(b);
    const recovered = await b.read();
    expect(recovered.offers).toEqual(pending.offers);
    assertDispatchRun(replay, runner, recovered);
    const offered = await b.readInitial();
    expect(() => assertDispatchRun(replay, runner, offered)).toThrow(
      "first dispatch",
    );
  });

  it.each(["order status", "prior job", "prior offer and task"] as const)(
    "refuses a first dispatch with %s on the previous read",
    async (change) => {
      const { runner, offered } = await dispatch();
      const b = booking();
      b.pending();
      if (change === "order status") b.order.status = "assigned";
      else {
        b.graph.dispatchJobs.push(b.job);
        if (change === "prior offer and task") {
          b.graph.dispatchAssignments.push(b.assignment);
          b.graph.driverTasks.push(b.task);
        }
      }
      const previous = await b.read(false);
      expect(() => assertDispatchRun(previous, runner, offered)).toThrow(
        "first dispatch",
      );
    },
  );

  it.each([
    { status: "already_assigned" },
    { round: 2 },
    { orderId: "other" },
    { dispatchJobId: "other" },
    { assignmentId: "other" },
    { taskId: "other" },
    { acceptanceDeadline: new Date(0).toISOString() },
  ])("rejects mismatched first offer result %j", async (change) => {
    const { pending, runner, offered } = await dispatch();
    Object.assign(runner.result, change);
    expect(() => assertDispatchRun(pending, runner, offered)).toThrow(
      "new offer",
    );
  });

  it("rejects a different qualification between enqueue and dispatch", async () => {
    const { pending, runner, b } = await dispatch();
    for (const target of [b.order, b.assignment, b.task]) {
      target.bookingQualification.scopeVersion++;
    }
    const offered = await b.readInitial();
    expect(() => assertDispatchRun(pending, runner, offered)).toThrow(
      "pending dispatch work",
    );
  });

  it("rejects a different confirmed load between enqueue and dispatch", async () => {
    const { pending, runner } = await dispatch();
    const b = booking({ confirmedPayload: { ...payload, passengerCount: 3 } });
    for (const record of [b.order, b.assignment, b.task])
      record.bookingRequirements.passengerCount = 3;
    runner.result.acceptanceDeadline = b.assignment.acceptanceDeadline;
    const offered = await b.readInitial();
    expect(() => assertDispatchRun(pending, runner, offered)).toThrow(
      "pending dispatch work",
    );
  });

  it.each([
    { success: false },
    { workId: "replacement" },
    { commandId: "other" },
    { workType: "finalize_recording" },
  ])("rejects the wrong runner result %j", async (change) => {
    const { pending, runner, offered } = await dispatch();
    expect(() =>
      assertDispatchRun(pending, { ...runner, ...change }, offered),
    ).toThrow("pending dispatch work");
  });

  it("rejects a replacement after enqueue or after the runner returns", async () => {
    const { pending, runner, b } = await dispatch();
    b.work.work_id = "replacement";
    const replaced = await b.readInitial();
    expect(() => assertDispatchRun(pending, runner, replaced)).toThrow(
      "pending dispatch work",
    );
    runner.workId = b.work.work_id;
    expect(() => assertDispatchRun(pending, runner, replaced)).toThrow(
      "pending dispatch work",
    );
  });

  it.each([
    { voice_session_id: "other" },
    { voice_session_id: null },
    { command_id: "other" },
    { dedupe_key: "other:request_dispatch" },
    { dedupe_key: "receipt:notify_booking_result" },
    { payload_ref: "other" },
    { payload_ref: null },
    { work_id: "" },
  ])(
    "rejects a misbound work item %j when pending and on replay",
    async (change) => {
      const b = booking();
      await b.readInitial();
      b.hangup();
      await b.readInitial();
      Object.assign(b.work, change);
      await expect(b.readInitial()).rejects.toThrow("dispatch work");
      const early = booking();
      early.pending();
      Object.assign(early.work, change);
      await expect(early.read(false)).rejects.toThrow("dispatch work");
    },
  );

  it("counts all dispatch work for the command, including a duplicate from another session", async () => {
    const { work, workRows, readInitial } = booking();
    workRows.push({
      ...work,
      work_id: "another-work",
      voice_session_id: "other",
      dedupe_key: "different",
    });
    await expect(readInitial()).rejects.toThrow("dispatch work");
    workRows.length = 0;
    await expect(readInitial()).rejects.toThrow("dispatch work");
  });

  it.each(["failed", "dead_letter"])(
    "rejects %s even before an offer is required",
    async (status) => {
      const b = booking();
      b.work.status = status;
      await expect(b.read(false)).rejects.toThrow("dispatch work");
    },
  );

  it.each(["first close", "replay"])(
    "detects a replacement with unchanged command and status at %s",
    async (phase) => {
      const b = booking();
      const before = await b.readInitial();
      b.hangup();
      if (phase === "first close") b.work.work_id = "replacement";
      const closed = await b.readInitial();
      if (phase === "replay") b.work.work_id = "replacement";
      const replayed = await b.readInitial();
      expect(() => assertHangupReplay(before, closed, replayed)).toThrow(
        "changed the committed booking or dispatch",
      );
    },
  );
});

describe("initial on-demand dispatch command (offline PG row boundary)", () => {
  it("rejects an absent command even with a completed work item", async () => {
    await expect(
      booking({ missingCommand: true }).readInitial(),
    ).rejects.toThrow("dispatch command");
  });

  it("reads the initial matching response even after the job was assigned", async () => {
    const { readInitial, hangup } = booking();
    const before = await readInitial();
    expect(before).toMatchObject({
      dispatchCommandId: "dispatch-command",
      dispatchJobs: [{ id: "job", status: "assigned" }],
    });
    hangup();
    assertHangupReplay(before, await readInitial(), await readInitial());
  });

  it.each([
    { status: "processing" },
    { status: "failed" },
    { status_code: 409 },
    { record_id: "" },
    { scope: "another-scope" },
    { idempotency_key: "another-key" },
    { tenant_id: "another-tenant" },
    { request_path: "another-path" },
    { payload_hash: "another-payload" },
    { response_body: null },
    { response_body: { dispatchJobId: "another-job", status: "matching" } },
    { response_body: { dispatchJobId: "job", status: "failed" } },
  ])(
    "rejects a missing or inconsistent completion field %j",
    async (change) => {
      const { command, readInitial } = booking();
      Object.assign(command, change);
      await expect(readInitial()).rejects.toThrow("dispatch command");
    },
  );

  it("rejects a runner job that does not own the live offer", async () => {
    const { command, readInitial } = booking();
    command.response_body.dispatchJobId = "another-job";
    await expect(readInitial("another-job")).rejects.toThrow("offer");
  });

  it("detects replacement of a completed record between closed snapshots", async () => {
    const { command, readInitial, hangup } = booking();
    const before = await readInitial();
    hangup();
    const closed = await readInitial();
    command.record_id = "replacement";
    const replayed = await readInitial();
    expect(() => assertHangupReplay(before, closed, replayed)).toThrow(
      "changed the committed booking or dispatch",
    );
  });
});

describe("recording completion during hangup replay (offline PG rows)", () => {
  it.each(["before first read", "between reads", "already bound"])(
    "checks the runner's session increment and order write (%s)",
    async (timing) => {
      const b = booking();
      const { close } = b.storage;
      const bound = timing === "already bound";
      if (bound) {
        Object.assign(b.order, {
          recordingId: close.recordingId,
          recordingEvidenceRef: "synthetic/manifest",
          complianceFlags: ["recording_bound"],
        });
      } else b.pending();
      const f = recordingFixture(fixture, b.storage);
      const observe = () =>
        f.reader.createdBooking({
          ...input,
          expectOffer: bound,
          ...(bound && { initialDispatchJobId: "job" }),
          ...(f.events.length && { close }),
        });
      const before = await observe();
      const hangup = () =>
        f.service.closeSessionWithFinalizeRecording({
          ...close,
          expectedSessionVersion: 4,
          expectedLeaseEpoch: 1,
        });
      expect(await hangup()).toMatchObject({ deduped: false });
      const early = timing === "before first read";
      const pending = early ? null : await observe();
      await f.appendClosure();
      await f.complete();
      const closed = pending ?? (await observe());
      expect(await hangup()).toMatchObject({
        deduped: true,
        workItemEnqueued: false,
      });
      const after = await observe();
      expect(f.events).toHaveLength(1);
      expect(f.jobs).toHaveLength(1);
      expect(f.patches).toHaveLength(bound ? 0 : 1);
      expect(b.order.complianceFlags).toEqual(["recording_bound"]);
      expect([
        closed.hangup?.sessionVersion,
        after.hangup?.sessionVersion,
      ]).toEqual([early ? 6 : 5, 6]);
      expect([
        before.orderVersion,
        closed.orderVersion,
        after.orderVersion,
      ]).toEqual(bound ? [2, 2, 2] : early ? [1, 2, 2] : [1, 1, 2]);
      assertHangupReplay(before, closed, after);
      assertHangupReplay(before, after, await observe());

      const rejects = (changed: typeof after) =>
        expect(() =>
          assertHangupReplay(before, early ? changed : closed, changed),
        ).toThrow();
      for (const change of [
        { orderVersion: 1 },
        { orderVersion: 3 },
        { orderRecordingSha256: "e".repeat(64) },
        { receiptId: "different" },
        { dispatchWorkId: "different" },
        { dispatchJobs: [{ id: "different", status: "assigned" as const }] },
      ])
        rejects({ ...after, ...change });
      if (!bound) {
        const replaced = {
          ...before,
          orderRecordingSha256: computePayloadHash({
            recordingId: "old",
            recordingEvidenceRef: "old/manifest",
          }),
        };
        expect(() =>
          assertHangupReplay(
            replaced,
            early
              ? closed
              : {
                  ...closed,
                  orderRecordingSha256: replaced.orderRecordingSha256,
                },
            after,
          ),
        ).toThrow();
        const unfinished = {
          ...after,
          hangup: { ...after.hangup!, completion: null, sessionVersion: 5 },
        };
        rejects(unfinished);
      }
      for (const flags of [
        [],
        ["recording_pending"],
        ["recording_bound", "recording_pending"],
        ["recording_bound", "recording_bound"],
      ]) {
        b.order.complianceFlags = flags;
        await expect(observe()).rejects.toThrow("recording");
      }
      b.order.complianceFlags = ["recording_bound"];
      b.order.recordingEvidenceRef = "other";
      await expect(observe()).rejects.toThrow("differs from the order");
    },
  );
});

describe("post-bridge drop with recording closure (offline PG rows)", () => {
  it.each(["session", "recorder"])(
    "binds the durable recording after media ACK with %s first",
    async (producer) => {
      const b = booking();
      b.pending();
      const f = recordingFixture(fixture, b.storage);
      const drop = await f.acknowledgedBridge();
      const bookingInput = { ...input, expectOffer: false };
      const before = await f.reader.createdBooking(bookingInput);
      if (producer === "recorder") await f.appendClosure();
      const result = await drop();
      expect(result.sessionClosed).toBe(true);
      expect(f.handoff.queue_status).toBe("caller_dropped");
      const close = {
        ...b.storage.close,
        closeEvent: {
          ...b.storage.close.closeEvent,
          sourceEventId: `session-close:${input.sessionId}`,
          occurredAt: f.events[0]!.occurred_at.toISOString(),
          payload: null,
        },
      };
      const read = () => f.reader.createdBooking({ ...bookingInput, close });
      const job = f.jobs[0]!;
      const original = JSON.parse(job.payload_ref);
      expect(original.recordingId).toBe(
        producer === "session" ? null : close.recordingId,
      );
      if (producer === "session") {
        await expect(read()).rejects.toThrow("finalize_recording");
        await f.appendClosure();
      }
      const closed = await read();
      expect(closed.hangup?.workPayloadSha256).toBe(
        computePayloadHash(original),
      );
      expect(await drop()).toEqual(result);
      assertHangupReplay(before, closed, await read());
      expect(f.events).toHaveLength(1);
      expect(f.jobs).toHaveLength(1);
      expect(f.journal).toHaveLength(1);

      const saved = f.journal.pop()!;
      await expect(read()).rejects.toThrow("finalize_recording");
      f.journal.push(saved, saved);
      await expect(read()).rejects.toThrow("closure");
      f.journal.pop();
      for (const key of [
        "callId",
        "legId",
        "brandId",
        "recordingId",
      ] as const) {
        const changed = structuredClone(saved);
        changed.payload.scope[key] = "foreign";
        f.journal[0] = changed;
        await expect(read()).rejects.toThrow("closure");
      }
      f.journal[0] = saved;
      for (const change of [
        { recordingId: "other" },
        { recordingId: undefined },
        { linkedOrderId: "other" },
        { closedAt: "other" },
        { callId: "other" },
        { voiceSessionId: "other" },
      ]) {
        job.payload_ref = JSON.stringify({ ...original, ...change });
        await expect(read()).rejects.toThrow("finalize_recording");
      }
      if (producer === "session") {
        job.payload_ref = JSON.stringify({
          ...original,
          recordingId: close.recordingId,
        });
        const substituted = await read();
        expect(() => assertHangupReplay(before, closed, substituted)).toThrow(
          "changed the close event",
        );
      }
      job.payload_ref = JSON.stringify(original);
      await f.complete();
      const after = await read();
      expect(after.hangup?.workPayloadSha256).toBe(
        computePayloadHash(original),
      );
      expect(after.orderVersion).toBe(before.orderVersion + 1);
      expect(f.patches).toHaveLength(1);
      assertHangupReplay(before, closed, after);
      expect(await drop()).toEqual(result);
      assertHangupReplay(before, after, await read());
      f.call.recordingId = "other";
      await expect(read()).rejects.toThrow("bound recording");
    },
  );
});

describe("recording compliance and carrier closure (offline PG rows)", () => {
  it.each([
    { complianceFlags: [] },
    { complianceFlags: ["recording_bound"] },
    { complianceFlags: ["recording_pending", "recording_bound"] },
    { recordingEvidenceRef: "stale/manifest" },
    { recordingId: "old" },
  ])(
    "requires an unbound order with pending evidence before first binding (%j)",
    async (change) => {
      const b = booking();
      b.pending();
      Object.assign(b.order, change);
      await expect(b.read(false)).rejects.toThrow("recording");
    },
  );

  it.each(["created", "recording_pending"])(
    "preserves unrelated flags while the runner clears stale markers on %s",
    async (status) => {
      const b = booking();
      b.pending();
      b.order.status = status;
      b.order.complianceFlags = [
        "recording_pending",
        "quiet_ride",
        "recording_pending_callback",
        "recording_missing",
      ];
      const f = recordingFixture(fixture, b.storage);
      const { close } = b.storage;
      const read = () =>
        f.reader.createdBooking({
          ...input,
          expectOffer: false,
          ...(f.events.length && { close }),
        });
      const before = await read();
      const hangup = () =>
        f.service.closeSessionWithFinalizeRecording({
          ...close,
          expectedSessionVersion: 4,
          expectedLeaseEpoch: 1,
        });
      await hangup();
      await f.appendClosure();
      const closed = await read();
      await f.complete();
      expect(await hangup()).toMatchObject({ deduped: true });
      const after = await read();
      expect(b.order.complianceFlags).toEqual([
        "quiet_ride",
        "recording_bound",
      ]);
      expect(after.orderStatus).toBe(
        status === "created" ? "created" : "ready_for_dispatch",
      );
      assertHangupReplay(before, closed, after);
      expect(() =>
        assertHangupReplay(before, closed, {
          ...after,
          orderStatus: "assigned",
        }),
      ).toThrow("committed booking");
      for (const flag of before.recordingExceptions) {
        b.order.complianceFlags = ["quiet_ride", "recording_bound", flag];
        await expect(read()).rejects.toThrow("recording");
      }
      b.order.complianceFlags = ["recording_bound"];
      const lostFlag = await read();
      expect(() => assertHangupReplay(before, closed, lostFlag)).toThrow(
        "committed booking",
      );
    },
  );

  it("uses the original leg for a carrier drop while bridging", async () => {
    const b = booking();
    b.pending();
    const f = recordingFixture(fixture, b.storage);
    const { carrier, drop } = f.pendingBridge();
    const bookingInput = { ...input, expectOffer: false };
    const before = await f.reader.createdBooking(bookingInput);
    expect(await drop()).toEqual({ sessionClosed: true });
    await f.appendClosure();
    const close = {
      ...b.storage.close,
      closeEvent: {
        ...b.storage.close.closeEvent,
        source: "pbx_handoff",
        sourceEventId: `session-close:${input.sessionId}`,
        payload: carrier,
      },
    };
    const read = () => f.reader.createdBooking({ ...bookingInput, close });
    const closed = await read();
    await f.complete();
    expect(await drop()).toEqual({ sessionClosed: false });
    assertHangupReplay(before, closed, await read());
    expect(f.events).toHaveLength(1);
    expect(f.jobs).toHaveLength(1);
  });
});
