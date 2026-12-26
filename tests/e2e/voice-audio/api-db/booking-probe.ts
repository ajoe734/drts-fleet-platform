import { createHash, randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import type {
  AutonomousDispatchOfferResult,
  VoiceAgentToolCall,
} from "@drts/contracts";
import { expect } from "vitest";
import {
  VoiceCapabilityGuard,
  VoiceCapabilityService,
} from "../../../../apps/api/src/common/auth";
import {
  IdempotencyRepository,
  IdempotencyService,
} from "../../../../apps/api/src/common/idempotency";
import { computePayloadHash } from "../../../../apps/api/src/common/idempotency/canonical-json";
import { OpsDispatchEventsService } from "../../../../apps/api/src/common/ops-dispatch-events.service";
import { AuditNotificationService } from "../../../../apps/api/src/modules/audit-notification/audit-notification.service";
import { CallcenterService } from "../../../../apps/api/src/modules/callcenter/callcenter.service";
import { VoiceHandoffQueueRepository } from "../../../../apps/api/src/modules/callcenter/voice-handoff-queue.repository";
import { VoiceHandoffQueueService } from "../../../../apps/api/src/modules/callcenter/voice-handoff-queue.service";
import { AcademyRepository } from "../../../../apps/api/src/modules/driver-academy/academy.repository";
import { AcademyService } from "../../../../apps/api/src/modules/driver-academy/academy.service";
import { DriverLeaveRepository } from "../../../../apps/api/src/modules/driver-leave/driver-leave.repository";
import { DriverLeaveService } from "../../../../apps/api/src/modules/driver-leave/driver-leave.service";
import { DriverProfileService } from "../../../../apps/api/src/modules/driver-profile/driver-profile.service";
import { GeoService } from "../../../../apps/api/src/modules/geo/geo.service";
import { MockGeoProvider } from "../../../../apps/api/src/modules/geo/mock-geo.provider";
import { VoiceLocationService } from "../../../../apps/api/src/modules/geo/voice-location.service";
import { OwnedAutonomousDispatchExecutorService } from "../../../../apps/api/src/modules/owned-mobility/owned-autonomous-dispatch-executor.service";
import { OwnedMobilityRepository } from "../../../../apps/api/src/modules/owned-mobility/owned-mobility.repository";
import { OwnedMobilityService } from "../../../../apps/api/src/modules/owned-mobility/owned-mobility.service";
import { OwnedMobilityTaskEventsService } from "../../../../apps/api/src/modules/owned-mobility/owned-mobility-task-events.service";
import { RegulatoryRegistryRepository } from "../../../../apps/api/src/modules/regulatory-registry/regulatory-registry.repository";
import { RegulatoryRegistryService } from "../../../../apps/api/src/modules/regulatory-registry/regulatory-registry.service";
import { ServiceAreaRepository } from "../../../../apps/api/src/modules/service-area/service-area.repository";
import { ServiceAreaService } from "../../../../apps/api/src/modules/service-area/service-area.service";
import { ServiceProductRepository } from "../../../../apps/api/src/modules/service-product/service-product.repository";
import { ServiceProductService } from "../../../../apps/api/src/modules/service-product/service-product.service";
import { EligibilityContextResolver } from "../../../../apps/api/src/modules/vehicle-eligibility/eligibility-context-resolver.service";
import { RuntimeEligibilityEvaluator } from "../../../../apps/api/src/modules/vehicle-eligibility/runtime-eligibility-evaluator.service";
import { VehicleEligibilityRepository } from "../../../../apps/api/src/modules/vehicle-eligibility/vehicle-eligibility.repository";
import { VehicleEligibilityService } from "../../../../apps/api/src/modules/vehicle-eligibility/vehicle-eligibility.service";
import { VoiceBookingAuthorizationService } from "../../../../apps/api/src/modules/voice-booking/voice-booking-authorization.service";
import {
  createVoiceBookingCommandAccess,
  VoiceCommandCheckpointAuthority,
} from "../../../../apps/api/src/modules/voice-booking/voice-booking-command-access";
import { VoiceBookingCommandService } from "../../../../apps/api/src/modules/voice-booking/voice-booking-command.service";
import { VoiceBookingDraftService } from "../../../../apps/api/src/modules/voice-booking/voice-booking-draft.service";
import { VoiceBookingRepository } from "../../../../apps/api/src/modules/voice-booking/voice-booking.repository";
import { VoiceCheckpointRepository } from "../../../../apps/api/src/modules/voice-booking/voice-checkpoint.repository";
import { VoiceCommandRunnerService } from "../../../../apps/api/src/modules/voice-booking/voice-command-runner.service";
import { VoiceConfirmationService } from "../../../../apps/api/src/modules/voice-booking/voice-confirmation.service";
import { VoiceContactService } from "../../../../apps/api/src/modules/voice-booking/voice-contact.service";
import { VoiceDomainToolPorts } from "../../../../apps/api/src/modules/voice-booking/voice-domain-tool-ports";
import { VoiceEvidenceService } from "../../../../apps/api/src/modules/voice-booking/voice-evidence.service";
import { VoiceHandoffService } from "../../../../apps/api/src/modules/voice-booking/voice-handoff.service";
import { VoiceHandoffToolPorts } from "../../../../apps/api/src/modules/voice-booking/voice-handoff-tool-ports";
import type { VoicePbxCallAdmissionResult } from "../../../../apps/api/src/modules/voice-booking/voice-pbx-admission.service";
import { VoiceSessionRepository } from "../../../../apps/api/src/modules/voice-booking/voice-session.repository";
import { VoiceSessionService } from "../../../../apps/api/src/modules/voice-booking/voice-session.service";
import { VoiceToolGatewayService } from "../../../../apps/api/src/modules/voice-booking/voice-tool-gateway.service";
import { captureR03CallerEvidence } from "../../../unit/voice-r03-confirm-utterance-evidence-20261210/bridge-fixture";
import type { VoiceAudioDatabaseRun } from "./postgres-run";
import {
  assertAwaitingFirstDispatch,
  assertDispatchRun,
  assertHangupReplay,
  bindVoiceAudioReadback,
} from "./readback";
import type { VoiceAudioFixture } from "./run-fixture";

const { EventEmitter2 } = createRequire(
  new URL("../../../../apps/api/package.json", import.meta.url),
)("@nestjs/event-emitter") as {
  EventEmitter2: new () => ConstructorParameters<
    typeof OpsDispatchEventsService
  >[0];
};

const digest = (value: unknown) =>
  createHash("sha256").update(JSON.stringify(value)).digest("hex");

/** D1 component probe. Location proposal, caller identity, playback and recorder
 * inputs are synthetic. Production services own confirmation and all results. */
export async function verifyBooking(
  run: VoiceAudioDatabaseRun,
  fixture: VoiceAudioFixture,
  admission: VoicePbxCallAdmissionResult,
) {
  const { database } = run;
  const { sessionId } = admission;
  const voice = new VoiceBookingRepository(database);
  const sessions = new VoiceSessionRepository(database);
  const sessionService = new VoiceSessionService(sessions);
  const session = await sessionService.getSession(sessionId);
  const auth = new VoiceBookingAuthorizationService(voice);
  const guard = new VoiceCapabilityGuard(new VoiceCapabilityService(), voice);
  const headers = { authorization: `Bearer ${admission.lineCapability.token}` };
  const area = new ServiceAreaService(new ServiceAreaRepository(database));
  await area.onModuleInit();
  const audit = new AuditNotificationService();
  const products = new ServiceProductService(
    audit,
    new ServiceProductRepository(database),
  );
  await products.onModuleInit();
  const emitter = new EventEmitter2();
  const events = new OpsDispatchEventsService(emitter, database);
  const supply = new RegulatoryRegistryRepository(database);
  // Peer migration can outlast the production location freshness window.
  await supply.upsertDriverLocation({
    driverId: fixture.driverId,
    ...fixture.pickup,
    accuracyM: 5,
    recordedAt: new Date().toISOString(),
  });
  const academy = new AcademyService(new AcademyRepository(database));
  const registry = new RegulatoryRegistryService(
    events,
    audit,
    new DriverProfileService(audit),
    supply,
    undefined,
    academy,
  );
  await registry.onModuleInit();
  expect(
    registry
      .listSupplyPairs()
      .map(({ driverId, vehicleId }) => ({ driverId, vehicleId })),
  ).toEqual([{ driverId: fixture.driverId, vehicleId: fixture.vehicleId }]);
  const tasks = new OwnedMobilityTaskEventsService(emitter, database);
  const orders = new OwnedMobilityRepository(database);
  const eligibilityRepository = new VehicleEligibilityRepository(database);
  const eligibility = new VehicleEligibilityService(
    registry,
    audit,
    eligibilityRepository,
    products,
  );
  await eligibility.onModuleInit();
  const evaluator = new RuntimeEligibilityEvaluator(
    new EligibilityContextResolver(registry, products, eligibility),
    audit,
    eligibilityRepository,
    academy,
    new DriverLeaveService(new DriverLeaveRepository(database)),
  );
  const idempotency = new IdempotencyService(
    new IdempotencyRepository(database),
  );
  const mobility = new OwnedMobilityService(
    registry,
    audit,
    new CallcenterService(audit, undefined, voice),
    tasks,
    events,
    orders,
    undefined,
    eligibility,
    products,
    emitter,
    evaluator,
    undefined,
    undefined,
    area,
    undefined,
    idempotency,
  );
  const drafts = new VoiceBookingDraftService(
    voice,
    new VoiceLocationService(new GeoService(new MockGeoProvider())),
    area,
    products,
  );
  const evidence = new VoiceEvidenceService(
    new VoiceCheckpointRepository(database),
    voice,
  );
  const confirmation = new VoiceConfirmationService(voice, evidence, drafts);
  const dispatch = new OwnedAutonomousDispatchExecutorService(
    mobility,
    orders,
    tasks,
    events,
    idempotency,
  );
  const commands = new VoiceBookingCommandService(
    voice,
    evidence,
    products,
    area,
    createVoiceBookingCommandAccess(
      new VoiceCapabilityService(),
      guard,
      voice,
      new VoiceCommandCheckpointAuthority(voice),
    ),
  );
  const runner = new VoiceCommandRunnerService(
    commands,
    orders,
    dispatch,
    undefined,
    undefined,
    {
      async finalizeRecording({ scope }) {
        if (!scope.legId) throw new Error("Missing synthetic carrier leg");
        const manifest = Buffer.from(JSON.stringify(scope));
        const endedAt = new Date().toISOString();
        return {
          scope: { ...scope, legId: scope.legId },
          recordingId: scope.recordingId,
          manifestRef: {
            objectKey: `synthetic/${scope.recordingId}/manifest`,
            objectVersion: "1",
            checksum: createHash("sha256").update(manifest).digest("hex"),
            byteLength: manifest.byteLength,
            durableAt: endedAt,
          },
          coverage: {
            startMs: 0,
            endMs: 1000,
            channels: ["inbound", "outbound"],
            closedEventId: randomUUID(),
            endedAt,
          },
          verifiedAt: endedAt,
        };
      },
    },
  );

  // The provider-free D1 adapter supplies only initial caller/transport inputs.
  const assertedCallerPhone = "+12025550101";
  await database.query(
    `UPDATE crm.phase1_call_sessions
        SET record = jsonb_set(record, '{callerPhone}', to_jsonb($2::text))
      WHERE call_id = $1`,
    [session.callId, assertedCallerPhone],
  );
  const legId = admission.carrierLegId;
  if (!legId) throw new Error("Admission did not create a carrier leg");
  const recordingId = `recording-${session.callId}`;
  await voice.withTransaction((tx) =>
    runner.enqueueWorkItem(tx, {
      voiceSessionId: sessionId,
      workType: "finalize_recording",
      dedupeKey: `finalize_recording:ai:${session.callId}`,
      payloadRef: JSON.stringify({ recordingId, legId }),
    }),
  );
  const recording = await runner.runOnce({
    supportedTypes: ["finalize_recording"],
  });
  expect(recording).toMatchObject({
    workType: "finalize_recording",
    success: true,
  });
  if (!recording?.workId) throw new Error("Missing recorder prerequisite");

  const ports = new VoiceDomainToolPorts(
    new VoiceHandoffToolPorts(
      voice,
      new VoiceHandoffService(
        sessions,
        sessionService,
        voice,
        new VoiceHandoffQueueService(new VoiceHandoffQueueRepository(database)),
      ),
    ),
    undefined,
    undefined,
    {
      sessions: sessionService,
      sessionRepository: sessions,
      contacts: new VoiceContactService(sessions),
      repository: voice,
      drafts,
      confirmation,
      credential: headers.authorization,
      commands,
    },
    undefined,
    undefined,
    { ownedMobility: mobility },
  );
  const callTool = async (
    toolCall: VoiceAgentToolCall,
    answer?: Awaited<ReturnType<typeof captureR03CallerEvidence>>,
  ) => {
    const current = await sessionService.getSession(sessionId);
    const gateway = new VoiceToolGatewayService(guard, voice, auth, ports, {
      headers,
      deadline: Date.now() + 25_000,
      signal: new AbortController().signal,
    });
    return gateway.executeToolCall({
      toolCall,
      trustedContext: {
        voiceSessionId: sessionId,
        resourceScopeId: fixture.scopeId,
        routeProfileVersion: fixture.routeProfileVersion,
        controlOwner: current.controlOwner,
        leaseEpoch: current.leaseEpoch,
        sessionVersion: current.sessionVersion,
        providerConnectionGeneration:
          answer?.confirmationUtterance?.playbackGeneration ?? 1,
        ...(answer ?? {
          providerResponseId: randomUUID(),
          providerCallId: session.providerCallId,
          sourceUtteranceRefs: [randomUUID()],
        }),
        executionRef: randomUUID(),
        inputEpoch: current.inputEpoch,
        lastProcessedInputSequence: current.lastAppliedControlSequence,
      },
    });
  };

  const taskRef = randomUUID();
  const operationRef = `op_${randomUUID()}`;
  const expiresAt = new Date(Date.now() + 120_000).toISOString();
  const now = new Date().toISOString();
  function location(label: string, point: { lat: number; lng: number }) {
    return {
      rawText: label,
      selectedCandidateId: randomUUID(),
      entranceId: null,
      resolutionVersion: "v1",
      validUntil: expiresAt,
      address: {
        ...point,
        address: label,
        normalizedAddress: label,
        geocodeConfidence: "exact",
        resolvedAt: now,
        coordinateSource: "provider_candidate",
      },
    };
  }
  // Pin the independent policy inputs before the confirmation transaction
  // refreshes them. Never derive the expected versions from the order.
  const scope = await voice.findResourceScopeById(session.resourceScopeId);
  const { record: product, policy } = await new ServiceProductRepository(
    database,
  ).findRuntimeContext("ordinary_taxi", "taxi_realtime");
  if (
    !scope ||
    scope.scopeId !== fixture.scopeId ||
    scope.brandId !== fixture.brandId ||
    scope.status !== "active" ||
    !product?.active ||
    product.timing !== "realtime" ||
    product.serviceProductType !== "taxi_realtime" ||
    !policy?.active ||
    policy.runtimeProfileCode !== "ordinary_taxi" ||
    policy.serviceProductCode !== product.serviceProductType
  ) {
    throw new Error("Missing D1 booking scope or product policy");
  }

  async function storeStop(field: "pickup" | "dropoff") {
    const locationRef = `locref_${randomUUID()}`;
    const resolvedLocation = {
      ...location(`Synthetic ${field}`, fixture[field]),
      locationRef,
    };
    const task = await voice.upsertLocationTask({
      voiceSessionId: sessionId,
      taskRef,
      field,
      locationTaskRef: `loctask_${randomUUID()}`,
      resolutionState: "operationally_validated",
      currentClues: [],
      rejectedCandidateRefs: [],
      candidates: [],
      selectedCandidateRef: resolvedLocation.selectedCandidateId,
      locationRef,
      locationKind: "street_address",
      resolvedLocation,
      pickupPlan: null,
      operationalStatus: "eligible",
      expiresAt,
    });
    expect(task).toMatchObject({
      voiceSessionId: sessionId,
      taskRef,
      field,
      locationRef,
      operationalStatus: "eligible",
    });
    const snapshot = await voice.findResolvedLocationByRef(
      sessionId,
      locationRef,
    );
    expect(snapshot).toEqual({
      ...resolvedLocation,
      pickupPlan: null,
      operationalStatus: "eligible",
    });
    return { locationRef, snapshot };
  }
  const pickup = await storeStop("pickup");
  const dropoff = await storeStop("dropoff");
  const payload = {
    qualificationScope: {
      resourceScopeId: scope.scopeId,
      scopeVersion: scope.version,
    },
    scopeOwner: {
      brandId: scope.brandId,
      operatingUnitId: scope.operatingUnitId,
    },
    runtimePolicyUpdatedAt: policy.updatedAt,
    serviceProductUpdatedAt: product.updatedAt,
    pickupLocation: pickup.snapshot,
    dropoffLocation: dropoff.snapshot,
    timing: { mode: "on_demand" },
    passengerCount: 1,
    luggageCount: 0,
  };
  const intent = await voice.createOrGetTaskIntent({
    voiceSessionId: sessionId,
    taskRef,
    operationRef,
    action: "create_owned_order",
    effect: "create_booking",
  });
  const proposal = await voice.createProposal({
    voiceSessionId: sessionId,
    taskRef,
    operationRef,
    intentId: intent.intentId,
    proposalRef: `prop_${randomUUID()}`,
    proposalVersion: 1,
    effect: "create_booking",
    resourceRefs: [],
    payload,
    payloadHash: computePayloadHash(payload),
    resourceVersions: {},
    policyVersion: `scope-v${scope.version}`,
    locationEvidenceRefs: [pickup.locationRef, dropoff.locationRef],
    authoritativeReadback: "Synthetic pickup and dropoff",
    readbackVersion: "v1",
    confirmationPurpose: "create_booking",
    expiresAt,
  });
  const { proposalRef } = proposal;
  const presented = await callTool({
    name: "present_confirmation",
    args: { proposal_ref: proposalRef },
  });
  const confirmationId = presented.data.confirmation_id;
  const playbackId = presented.data.readback_playback_id;
  if (
    presented.outcome !== "ok" ||
    typeof confirmationId !== "string" ||
    typeof playbackId !== "string" ||
    presented.data.proposal_ref !== proposalRef ||
    presented.data.proposal_version !== proposal.proposalVersion ||
    presented.data.effect !== proposal.effect ||
    presented.data.authoritative_readback !== proposal.authoritativeReadback
  ) {
    throw new Error(
      `Formal confirmation presentation failed (${presented.error_code ?? "proposal mismatch"})`,
    );
  }
  const confirm = {
    name: "respond_to_confirmation",
    args: { proposal_ref: proposalRef, decision: "confirm" },
  } as const;
  expect((await callTool(confirm)).error_code).toBe("CONFIRMATION_NOT_ARMED");
  expect(
    await commands.query(headers.authorization, sessionId, intent.intentId),
  ).toBeNull();
  let playback:
    | {
        playbackSequence: number;
        playbackGeneration: number;
        armedAtInputEpoch: number;
      }
    | undefined;
  const answer = await captureR03CallerEvidence(
    sessionId,
    confirmationId,
    async (meta) => {
      // Pin the session epoch at playback completion independently of the
      // confirmation JSON that the readback checks after each operation.
      const { inputEpoch } = await sessionService.getSession(sessionId);
      const armed = await confirmation.markProposalReadbackCompleted({
        voiceSessionId: sessionId,
        confirmationId,
        ...meta,
      });
      expect(armed).toBe(true);
      playback = { ...meta, armedAtInputEpoch: inputEpoch };
      return armed;
    },
  );
  if (!playback) throw new Error("Missing confirmation playback observation");
  const booked = await callTool(confirm, answer);
  const orderId = booked.data.booking_ref;
  if (booked.outcome !== "ok" || typeof orderId !== "string") {
    throw new Error(
      `Formal confirmed booking failed (${booked.error_code ?? "missing ID"})`,
    );
  }
  const expectedBooking = {
    effect: "create_booking",
    task_ref: taskRef,
    operation_ref: operationRef,
    booking_ref: orderId,
    receipt_status: "succeeded",
  };
  expect(booked.data).toMatchObject(expectedBooking);
  const readback = bindVoiceAudioReadback(run, fixture);
  const input = {
    sessionId,
    presentation: {
      callId: session.callId,
      assertedCallerPhone,
      principalId: admission.lineCapability.claims.servicePrincipalId,
      playbackId,
      ...playback,
      sourceUtteranceRefs: answer.sourceUtteranceRefs,
      proposal,
    },
    intentId: intent.intentId,
    proposalRef,
    confirmationId,
    operationRef,
    orderId,
    recordingWorkId: recording.workId,
  };
  const bookedSnapshot = await readback.createdBooking({
    ...input,
    expectOffer: false,
  });
  assertAwaitingFirstDispatch(bookedSnapshot);
  expect((await callTool(confirm)).data).toMatchObject({
    ...expectedBooking,
    idempotent_replay: true,
  });
  const replayed = await readback.createdBooking({
    ...input,
    expectOffer: false,
  });
  assertAwaitingFirstDispatch(replayed);
  expect(replayed).toEqual(bookedSnapshot);

  const dispatched = await runner.runOnce({
    supportedTypes: ["request_dispatch"],
  });
  const offer = dispatched?.result as AutonomousDispatchOfferResult | undefined;
  if (
    offer?.status !== "offered" ||
    offer.orderId !== orderId ||
    offer.driverId !== fixture.driverId ||
    offer.vehicleId !== fixture.vehicleId ||
    !offer.dispatchJobId
  ) {
    throw new Error("Expected a new offer for the committed order");
  }
  const offeredInput = {
    ...input,
    expectOffer: true,
    initialDispatchJobId: offer.dispatchJobId,
  };
  const before = await readback.createdBooking(offeredInput);
  assertDispatchRun(replayed, dispatched, before);
  const current = await sessionService.getSession(sessionId);
  const close = {
    voiceSessionId: sessionId,
    expectedSessionVersion: current.sessionVersion,
    expectedLeaseEpoch: current.leaseEpoch,
    pbxCarrierLegId: legId,
    recordingId,
    closeEvent: {
      source: "media_worker",
      sourceEventId: randomUUID(),
      occurredAt: new Date().toISOString(),
      sequence: current.lastAppliedControlSequence + 1,
      eventType: "call.ended",
      payload: { reason: "caller_hangup" },
    },
  } as const;
  expect(
    await sessionService.closeSessionWithFinalizeRecording(close),
  ).toMatchObject({
    deduped: false,
    workItemEnqueued: true,
  });
  const closedInput = { ...offeredInput, close };
  const closed = await readback.createdBooking(closedInput);
  expect(
    await sessionService.closeSessionWithFinalizeRecording(close),
  ).toMatchObject({
    deduped: true,
    workItemEnqueued: false,
  });
  await expect(callTool(confirm)).rejects.toThrow("voice_session_not_owner");
  const reconciled = await commands.query(
    headers.authorization,
    sessionId,
    intent.intentId,
  );
  expect(reconciled).toMatchObject({
    commandId: before.receiptId,
    action: before.action,
    intentId: before.intentId,
    brandId: fixture.brandId,
    callId: session.callId,
    orderId,
    resultVersion: before.receiptVersion,
    status: "succeeded",
  });
  const after = await readback.createdBooking(closedInput);
  assertHangupReplay(before, closed, after);
  return {
    prePlaybackDenied: true,
    confirmedReplayStable: true,
    hangupReplayStable: true,
    afterCloseReconciliation: true,
    bookingReadbackSha256: digest(after),
    receiptVersion: after.receiptVersion,
    orderVersion: after.orderVersion,
    dispatchJobCount: after.dispatchJobs.length,
    offerCount: after.offers.length,
    driverTaskCount: after.driverTasks.length,
  };
}
