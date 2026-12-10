import { describe, expect, it } from "vitest";
import { EventEmitter } from "node:events";
import type {
  OwnedOrderRecord,
  TrustedExecutionContext,
  VoiceResolvedLocation,
} from "@drts/contracts";

import { ApiRequestError } from "../../../apps/api/src/common/api-envelope";
import { AuditNotificationService } from "../../../apps/api/src/modules/audit-notification/audit-notification.service";
import { CallcenterService } from "../../../apps/api/src/modules/callcenter/callcenter.service";
import { DriverProfileService } from "../../../apps/api/src/modules/driver-profile/driver-profile.service";
import { OpsDispatchEventsService } from "../../../apps/api/src/common/ops-dispatch-events.service";
import { OwnedMobilityRepository } from "../../../apps/api/src/modules/owned-mobility/owned-mobility.repository";
import { OwnedMobilityService } from "../../../apps/api/src/modules/owned-mobility/owned-mobility.service";
import { OwnedMobilityTaskEventsService } from "../../../apps/api/src/modules/owned-mobility/owned-mobility-task-events.service";
import { RegulatoryRegistryService } from "../../../apps/api/src/modules/regulatory-registry/regulatory-registry.service";
import { ServiceAreaService } from "../../../apps/api/src/modules/service-area/service-area.service";
import { ServiceProductService } from "../../../apps/api/src/modules/service-product/service-product.service";
import { VoiceBookingDraftService } from "../../../apps/api/src/modules/voice-booking/voice-booking-draft.service";
import {
  createVoiceBookingCreateEffectHandler,
  createVoiceBookingCreateToolPort,
  type VoiceBookingLocationReader,
} from "../../../apps/api/src/modules/voice-booking/voice-booking-create-tools";
import type {
  VoiceBookingRepository,
  VoiceIntentRecord,
  VoiceProposalRecord,
  VoiceSessionRecord,
} from "../../../apps/api/src/modules/voice-booking/voice-booking.repository";
import type { VoiceVerifiedExecutionContext } from "../../../apps/api/src/modules/voice-booking/voice-customer-service-ports";
import { PassengerBookingService } from "../../../apps/api/src/modules/passenger-app/booking/passenger-booking.service";

const SID = "vs-book-1";
const SCOPE_ID = "33333333-3333-4333-8333-333333333333";
const CALL_ID = "call_book_1";

function makeCtx(executionRef: string): VoiceVerifiedExecutionContext {
  return {
    trusted: {
      voiceSessionId: SID,
      resourceScopeId: SCOPE_ID,
      routeProfileVersion: 1,
      controlOwner: "ai",
      leaseEpoch: 1,
      sessionVersion: 1,
      providerConnectionGeneration: 1,
      providerResponseId: "resp-1",
      providerCallId: "pcall-1",
      executionRef,
      sourceUtteranceRefs: [],
      inputEpoch: 1,
      lastProcessedInputSequence: 1,
    } as unknown as TrustedExecutionContext,
    conversationMode: "active",
    grant: null,
    activeTaskRef: null,
  };
}

function makeSession(overrides: Partial<VoiceSessionRecord> = {}): VoiceSessionRecord {
  const now = new Date().toISOString();
  return {
    voiceSessionId: SID,
    callId: CALL_ID,
    providerAccountId: "acct-1",
    providerCallId: "pcall-1",
    resourceScopeId: SCOPE_ID,
    lineBindingId: "line-1",
    routeProfileId: "route-1",
    routeProfileVersion: 1,
    dialogState: "active",
    mediaState: "active",
    controlOwner: "ai",
    leaseEpoch: 1,
    sessionVersion: 1,
    commitStatus: "committed",
    recordingState: "active",
    confirmationState: "idle",
    outcome: null,
    inputEpoch: 1,
    pendingInput: false,
    lastResolvedInputEpoch: 1,
    lastAppliedControlSequence: 1,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

/** In-memory double for the narrow intent/proposal/session surface both
 * `createVoiceBookingCreateToolPort` and `VoiceBookingDraftService` read
 * through -- mirrors query.test.ts's `makeRepoStub` convention of stubbing
 * `VoiceBookingRepository` at its public method boundary rather than
 * re-deriving its SQL. */
function makeRepositoryDouble(session: VoiceSessionRecord = makeSession()) {
  const intents = new Map<string, VoiceIntentRecord>();
  const proposals = new Map<string, VoiceProposalRecord>();
  const scope = {
    scopeId: SCOPE_ID,
    brandId: "brand-1",
    operatingUnitId: null,
    runtimeMapping: {
      runtimeProfileCode: "ordinary_taxi",
      serviceProductCode: "taxi_realtime",
    },
    grantedBy: "seed",
    status: "active",
    version: 1,
  };

  const repository = {
    async findSessionById(id: string) {
      return id === session.voiceSessionId ? session : null;
    },
    async findResourceScopeById(id: string) {
      return id === SCOPE_ID ? scope : null;
    },
    async createOrGetTaskIntent(input: {
      voiceSessionId: string;
      taskRef: string;
      operationRef: string;
      action: string;
      effect: string;
      targetResourceType?: string | null;
      targetResourceRef?: string | null;
    }) {
      const existing = [...intents.values()].find(
        (i) =>
          i.voiceSessionId === input.voiceSessionId &&
          i.operationRef === input.operationRef,
      );
      if (existing) return existing;
      const now = new Date().toISOString();
      const record: VoiceIntentRecord = {
        intentId: `intent_${intents.size + 1}`,
        voiceSessionId: input.voiceSessionId,
        action: input.action,
        currentDraftVersion: 1,
        boundOrderId: null,
        status: "pending",
        taskRef: input.taskRef,
        operationRef: input.operationRef,
        effect: input.effect,
        targetResourceType: input.targetResourceType ?? null,
        targetResourceRef: input.targetResourceRef ?? null,
        createdAt: now,
        updatedAt: now,
      };
      intents.set(record.intentId, record);
      return record;
    },
    async createProposal(input: {
      proposalRef: string;
      voiceSessionId: string;
      intentId: string;
      taskRef: string;
      operationRef: string;
      proposalVersion: number;
      effect: string;
      resourceRefs: string[];
      payload: Record<string, unknown>;
      payloadHash: string;
      resourceVersions: Record<string, string>;
      policyVersion: string;
      locationEvidenceRefs: string[];
      authoritativeReadback: string;
      readbackVersion: string;
      confirmationPurpose: string;
      expiresAt: string;
    }) {
      const existing = proposals.get(input.proposalRef);
      if (existing) return existing;
      const now = new Date().toISOString();
      const record: VoiceProposalRecord = {
        proposalId: `prop_${proposals.size + 1}`,
        proposalRef: input.proposalRef,
        voiceSessionId: input.voiceSessionId,
        intentId: input.intentId,
        taskRef: input.taskRef,
        operationRef: input.operationRef,
        proposalVersion: input.proposalVersion,
        effect: input.effect,
        resourceRefs: input.resourceRefs,
        payload: input.payload,
        payloadHash: input.payloadHash,
        resourceVersions: input.resourceVersions,
        policyVersion: input.policyVersion,
        identityGrantRef: null,
        locationEvidenceRefs: input.locationEvidenceRefs,
        amountMinor: null,
        currency: null,
        amountBasis: null,
        authoritativeReadback: input.authoritativeReadback,
        readbackVersion: input.readbackVersion,
        confirmationPurpose: input.confirmationPurpose,
        status: "prepared",
        expiresAt: input.expiresAt,
        createdAt: now,
        updatedAt: now,
      };
      proposals.set(record.proposalRef, record);
      return record;
    },
    async findProposalByRef(proposalRef: string) {
      return proposals.get(proposalRef) ?? null;
    },
  };

  return {
    repository: repository as unknown as VoiceBookingRepository,
    proposals,
    intents,
  };
}

function makeLocations(
  pickup: VoiceResolvedLocation,
  dropoff: VoiceResolvedLocation,
): VoiceBookingLocationReader {
  return {
    async getResolvedLocation(_voiceSessionId: string, locationRef: string) {
      if (locationRef === "locref_pickup") return pickup;
      if (locationRef === "locref_dropoff") return dropoff;
      return null;
    },
  };
}

function makeResolvedLocation(
  overrides: Partial<VoiceResolvedLocation>,
): VoiceResolvedLocation {
  return {
    rawText: "台北車站東三門",
    selectedCandidateId: "cand-1",
    entranceId: null,
    address: {
      address: "台北車站東三門",
      lat: 25.0478,
      lng: 121.5191,
      coordinateSource: "provider_candidate",
      geocodeConfidence: "exact",
      resolvedAt: new Date().toISOString(),
    },
    resolutionVersion: "provider:now",
    validUntil: new Date(Date.now() + 120_000).toISOString(),
    ...overrides,
  };
}

/** Real `VoiceBookingDraftService.qualify()` wired with real
 * `ServiceAreaService`/`ServiceProductService` defaults (TAIPEI_CORE covers
 * both coordinates below, same known-good location `ordercore.test.ts`
 * uses) and the session/scope repository double above; only
 * `VoiceLocationService.resolve()` is replaced because it is GEO's live
 * `GeoService.search()` seam, an external boundary for this task. */
function makeRealDraftService(repository: VoiceBookingRepository) {
  const products = new ServiceProductService(new AuditNotificationService());
  // DEFAULT_RUNTIME_SERVICE_PRODUCTS seeds "taxi_reservation" as inactive and
  // `updateServiceProduct` only mutates `this.records` (empty until a real
  // record is created), not that read-only default; create an active record
  // instead so a scheduled booking can qualify in this test.
  products.createServiceProduct({
    serviceProductType: "taxi_reservation",
    displayName: "Taxi Reservation",
    timing: "reservation",
    defaultBillingMode: "meter",
    active: true,
  });
  products.upsertRuntimeProfilePolicy({
    runtimeProfileCode: "ordinary_taxi",
    serviceProductCode: "taxi_realtime",
    active: true,
    effectiveFrom: "2020-01-01T00:00:00.000Z",
  });
  products.upsertRuntimeProfilePolicy({
    runtimeProfileCode: "ordinary_taxi",
    serviceProductCode: "taxi_reservation",
    active: true,
    effectiveFrom: "2020-01-01T00:00:00.000Z",
  });
  const areas = new ServiceAreaService();
  const locationsStub = {
    async resolve(selection: { rawText: string; candidateId: string }) {
      if (selection.candidateId === "cand-pickup") {
        return makeResolvedLocation({
          rawText: selection.rawText,
          selectedCandidateId: selection.candidateId,
          // Away from DEFAULT_STOP_POLICIES' TPE_STATION_PICKUP_BLOCK
          // (220m around 25.0478,121.517) so this is a genuinely
          // serviceable pickup curb, not the station's blocked one.
          address: {
            address: "台北市大安區仁愛路四段",
            lat: 25.0338,
            lng: 121.5436,
            coordinateSource: "provider_candidate",
            geocodeConfidence: "exact",
            resolvedAt: new Date().toISOString(),
          },
        });
      }
      return makeResolvedLocation({
        rawText: selection.rawText,
        selectedCandidateId: selection.candidateId,
        address: {
          address: "台北市信義區市府路1號",
          lat: 25.0375,
          lng: 121.5637,
          coordinateSource: "provider_candidate",
          geocodeConfidence: "exact",
          resolvedAt: new Date().toISOString(),
        },
      });
    },
  };
  return new VoiceBookingDraftService(
    repository,
    locationsStub as unknown as ConstructorParameters<
      typeof VoiceBookingDraftService
    >[1],
    areas,
    products,
  );
}

function createFakeVoiceDb(
  seed: { orders?: OwnedOrderRecord[]; callRecordings?: Map<string, Record<string, unknown>> } = {},
) {
  type Row = { aggregateVersion: number; record: OwnedOrderRecord };
  let committed = new Map<string, Row>(
    (seed.orders ?? []).map((o) => [
      o.orderId,
      { aggregateVersion: o.aggregateVersion ?? 1, record: structuredClone(o) },
    ]),
  );
  const callRecordings = seed.callRecordings ?? new Map();
  let txState: Map<string, Row> | null = null;

  function activeState() {
    return txState ?? committed;
  }

  function execute(sql: string, params: unknown[] = []) {
    const normalized = sql.replace(/\s+/g, " ").trim();
    if (normalized === "BEGIN") {
      txState = new Map(
        [...committed].map(([k, v]) => [
          k,
          { aggregateVersion: v.aggregateVersion, record: structuredClone(v.record) },
        ]),
      );
      return { rows: [] };
    }
    if (normalized === "COMMIT") {
      if (txState) committed = txState;
      txState = null;
      return { rows: [] };
    }
    if (normalized === "ROLLBACK") {
      txState = null;
      return { rows: [] };
    }
    if (normalized.startsWith("SET LOCAL")) return { rows: [] };
    if (normalized.startsWith("INSERT INTO ops.phase1_owned_orders")) {
      const orderId = params[0] as string;
      const recordJson = params[14] as string;
      const state = activeState();
      if (state.has(orderId)) return { rows: [] };
      state.set(orderId, {
        aggregateVersion: 1,
        record: JSON.parse(recordJson) as OwnedOrderRecord,
      });
      return { rows: [{ aggregate_version: 1 }] };
    }
    if (normalized.startsWith("SELECT record, aggregate_version")) {
      const orderId = params[0] as string;
      const row = activeState().get(orderId);
      if (!row) return { rows: [] };
      return {
        rows: [
          {
            record: structuredClone(row.record),
            aggregate_version: row.aggregateVersion,
          },
        ],
      };
    }
    if (normalized.startsWith("SELECT record FROM ops.phase1_owned_orders")) {
      const orderId = params[0] as string;
      const row = committed.get(orderId);
      if (!row) return { rows: [] };
      return { rows: [{ record: structuredClone(row.record) }] };
    }
    if (normalized.startsWith("SELECT record FROM crm.phase1_call_sessions")) {
      const callId = params[0] as string;
      const record = callRecordings.get(callId);
      return record ? { rows: [{ record }] } : { rows: [] };
    }
    throw new Error(`createFakeVoiceDb: unhandled SQL: ${normalized}`);
  }

  const db = {
    isEnabled: () => true,
    query: async (sql: string, params?: unknown[]) => execute(sql, params ?? []),
    connect: async () => ({
      query: async (sql: string, params?: unknown[]) => execute(sql, params ?? []),
      release: () => undefined,
    }),
  };

  return {
    db,
    getCommitted(orderId: string) {
      return committed.get(orderId) ?? null;
    },
    countOrders() {
      return committed.size;
    },
  };
}

function createRealOwnedMobilityService(repository?: OwnedMobilityRepository) {
  const auditService = new AuditNotificationService();
  const callcenterService = new CallcenterService(auditService);
  const regulatoryRegistryService = new RegulatoryRegistryService(
    new OpsDispatchEventsService(new EventEmitter() as never),
    auditService,
    new DriverProfileService(auditService),
  );
  return new OwnedMobilityService(
    regulatoryRegistryService,
    auditService,
    callcenterService,
    new OwnedMobilityTaskEventsService(new EventEmitter() as never),
    new OpsDispatchEventsService(new EventEmitter() as never),
    repository,
    undefined,
  );
}

describe("VCS-BOOK-001: prepare_booking never creates an order", () => {
  it("builds an on_demand proposal from a qualified snapshot without mutating any order", async () => {
    const { repository } = makeRepositoryDouble();
    const port = createVoiceBookingCreateToolPort({
      draft: {
        async qualify() {
          return {
            bookingRequirements: {
              passengerCount: 1,
              luggageCount: 0,
              luggageSize: "standard",
              requiredCapabilities: [],
              bookerContact: { name: "Voice Caller", phone: "0912345678" },
              passengerContact: { name: "Voice Caller", phone: "0912345678" },
              driverContactRole: "passenger",
              policyVersion: "scope-v1",
              validationReference: "ref-1",
            },
            bookingQualification: {
              resourceScopeId: SCOPE_ID,
              scopeVersion: 1,
              runtimeProfileCode: "ordinary_taxi",
              serviceProductCode: "taxi_realtime",
              requestedAt: new Date().toISOString(),
              timeZone: "Asia/Taipei",
              timingMode: "on_demand",
              pickup: makeResolvedLocation({}),
              dropoff: makeResolvedLocation({}),
              serviceArea: {
                decision: "serviceable",
                serviceProductType: "taxi_realtime",
                evaluatedAt: new Date().toISOString(),
                stops: [],
                serviceAreaCodes: [],
                geometryVersionRefs: [],
                reasonCodes: [],
                reasonMessages: [],
              } as never,
              validatedAt: new Date().toISOString(),
              validUntil: new Date(Date.now() + 120_000).toISOString(),
            },
          };
        },
      },
      locations: makeLocations(
        makeResolvedLocation({}),
        makeResolvedLocation({}),
      ),
      repository,
      sessions: { async findAssertedCallerPhone() { return "0912345678"; } },
    });

    const result = await port.prepareBooking(
      {
        pickup_location_ref: "locref_pickup",
        dropoff_location_ref: "locref_dropoff",
        timing: { mode: "on_demand" },
        passenger_count: 1,
      },
      makeCtx("exec-prepare-1"),
    );

    expect(result.outcome).toBe("ok");
    expect(result.data.effect).toBe("create_booking");
    expect(result.suggested_next_actions).toContain("present_confirmation");
  });

  it("rejects with RESOURCE_NOT_ACCESSIBLE when a location ref has not been resolved", async () => {
    const { repository } = makeRepositoryDouble();
    const port = createVoiceBookingCreateToolPort({
      draft: { async qualify() { throw new Error("must not be called"); } },
      locations: makeLocations(makeResolvedLocation({}), makeResolvedLocation({})),
      repository,
      sessions: { async findAssertedCallerPhone() { return "0912345678"; } },
    });

    const result = await port.prepareBooking(
      {
        pickup_location_ref: "locref_unknown",
        dropoff_location_ref: "locref_dropoff",
        timing: { mode: "on_demand" },
        passenger_count: 1,
      },
      makeCtx("exec-prepare-2"),
    );

    expect(result.outcome).toBe("rejected");
    expect(result.error_code).toBe("RESOURCE_NOT_ACCESSIBLE");
    expect(result.suggested_next_actions).toContain("resolve_location");
  });

  it("maps a product handoff rejection to CAPABILITY_UNAVAILABLE with a request_handoff suggestion", async () => {
    const { repository } = makeRepositoryDouble();
    const port = createVoiceBookingCreateToolPort({
      draft: {
        async qualify() {
          throw new ApiRequestError(
            409,
            "VOICE_PRODUCT_HANDOFF_REQUIRED",
            "This runtime requires its dedicated operator.",
          );
        },
      },
      locations: makeLocations(makeResolvedLocation({}), makeResolvedLocation({})),
      repository,
      sessions: { async findAssertedCallerPhone() { return "0912345678"; } },
    });

    const result = await port.prepareBooking(
      {
        pickup_location_ref: "locref_pickup",
        dropoff_location_ref: "locref_dropoff",
        timing: { mode: "on_demand" },
        passenger_count: 1,
      },
      makeCtx("exec-prepare-3"),
    );

    expect(result.outcome).toBe("rejected");
    expect(result.error_code).toBe("CAPABILITY_UNAVAILABLE");
    expect(result.suggested_next_actions).toContain("request_handoff");
  });

  it("rejects without a dialable asserted caller phone", async () => {
    const { repository } = makeRepositoryDouble();
    const port = createVoiceBookingCreateToolPort({
      draft: { async qualify() { throw new Error("must not be called"); } },
      locations: makeLocations(makeResolvedLocation({}), makeResolvedLocation({})),
      repository,
      sessions: { async findAssertedCallerPhone() { return null; } },
    });

    const result = await port.prepareBooking(
      {
        pickup_location_ref: "locref_pickup",
        dropoff_location_ref: "locref_dropoff",
        timing: { mode: "on_demand" },
        passenger_count: 1,
      },
      makeCtx("exec-prepare-4"),
    );

    expect(result.outcome).toBe("rejected");
    expect(result.error_code).toBe("IDENTITY_REQUIRED");
  });
});

describe("VCS-BOOK-001: create_booking confirms through the real qualification + repository path", () => {
  it("creates one immediate order and one independent scheduled order via the real create/qualification/repository seam", async () => {
    const { repository } = makeRepositoryDouble();
    const draft = makeRealDraftService(repository as unknown as VoiceBookingRepository);
    const fakeDb = createFakeVoiceDb({
      callRecordings: new Map([
        [
          CALL_ID,
          { recordingState: "bound", recordingId: "rec-1", recordingEvidenceRef: "chk-1" },
        ],
      ]),
    });
    const ownedRepository = new OwnedMobilityRepository(fakeDb.db as never);
    const ownedMobility = createRealOwnedMobilityService(ownedRepository);

    const port = createVoiceBookingCreateToolPort({
      draft,
      locations: makeLocations(
        makeResolvedLocation({ selectedCandidateId: "cand-pickup" }),
        makeResolvedLocation({ selectedCandidateId: "cand-dropoff" }),
      ),
      repository,
      sessions: { async findAssertedCallerPhone() { return "0912345678"; } },
    });
    const effectHandler = createVoiceBookingCreateEffectHandler({
      repository,
      ownedMobility,
      dbExecutor: fakeDb.db as never,
    });

    async function bookOneLeg(
      executionRef: string,
      timing:
        | { mode: "on_demand" }
        | { mode: "scheduled"; pickup_at: string; time_zone: "Asia/Taipei" },
    ) {
      const prepared = await port.prepareBooking(
        {
          pickup_location_ref: "locref_pickup",
          dropoff_location_ref: "locref_dropoff",
          timing,
          passenger_count: 1,
        },
        makeCtx(executionRef),
      );
      expect(prepared.outcome).toBe("ok");
      const proposalRef = prepared.data.proposal_ref as string;
      const operationRef = prepared.data.operation_ref as string;
      const taskRef = prepared.data.task_ref as string;
      const stored = await repository.findProposalByRef(proposalRef);
      if (!stored) throw new Error("proposal missing");
      const receipt = await effectHandler.executeConfirmedEffect({
        voiceSessionId: SID,
        proposal: {
          proposalRef,
          operationRef,
          taskRef,
          effect: "create_booking",
          payloadHash: stored.payloadHash,
        } as never,
        slot: {} as never,
        evidence: {} as never,
        grant: null,
      });
      return receipt;
    }

    const immediate = await bookOneLeg("exec-create-1", { mode: "on_demand" });
    const scheduled = await bookOneLeg("exec-create-2", {
      mode: "scheduled",
      pickup_at: new Date(Date.now() + 3_600_000).toISOString(),
      time_zone: "Asia/Taipei",
    });

    expect(immediate.state).toBe("succeeded");
    expect(scheduled.state).toBe("succeeded");
    expect(immediate.resourceRef).not.toBe(scheduled.resourceRef);
    expect(fakeDb.countOrders()).toBe(2);

    const immediateOrder = fakeDb.getCommitted(immediate.resourceRef!)!.record;
    const scheduledOrder = fakeDb.getCommitted(scheduled.resourceRef!)!.record;
    expect(immediateOrder.dispatchSemantics).toBe("realtime");
    expect(immediateOrder.orderDomain).toBe("owned");
    expect(immediateOrder.orderSource).toBe("phone");
    expect(immediateOrder.serviceBucket).toBe("standard_taxi");
    expect(scheduledOrder.dispatchSemantics).toBe("reservation");
    expect(scheduledOrder.timingMode).toBe("scheduled");
  });

  it("treats a retried confirm (after a timeout) as idempotent instead of creating a second order", async () => {
    const { repository } = makeRepositoryDouble();
    const draft = makeRealDraftService(repository as unknown as VoiceBookingRepository);
    const fakeDb = createFakeVoiceDb({
      callRecordings: new Map([
        [CALL_ID, { recordingState: "bound", recordingId: "rec-1", recordingEvidenceRef: "chk-1" }],
      ]),
    });
    const ownedRepository = new OwnedMobilityRepository(fakeDb.db as never);
    const ownedMobility = createRealOwnedMobilityService(ownedRepository);
    const port = createVoiceBookingCreateToolPort({
      draft,
      locations: makeLocations(
        makeResolvedLocation({ selectedCandidateId: "cand-pickup" }),
        makeResolvedLocation({ selectedCandidateId: "cand-dropoff" }),
      ),
      repository,
      sessions: { async findAssertedCallerPhone() { return "0912345678"; } },
    });
    const effectHandler = createVoiceBookingCreateEffectHandler({
      repository,
      ownedMobility,
      dbExecutor: fakeDb.db as never,
    });

    const prepared = await port.prepareBooking(
      {
        pickup_location_ref: "locref_pickup",
        dropoff_location_ref: "locref_dropoff",
        timing: { mode: "on_demand" },
        passenger_count: 1,
      },
      makeCtx("exec-retry-1"),
    );
    const proposalRef = prepared.data.proposal_ref as string;
    const operationRef = prepared.data.operation_ref as string;
    const taskRef = prepared.data.task_ref as string;
    const stored = await repository.findProposalByRef(proposalRef);
    if (!stored) throw new Error("proposal missing");
    const proposal = {
      proposalRef,
      operationRef,
      taskRef,
      effect: "create_booking",
      payloadHash: stored.payloadHash,
    } as never;

    const first = await effectHandler.executeConfirmedEffect({
      voiceSessionId: SID,
      proposal,
      slot: {} as never,
      evidence: {} as never,
      grant: null,
    });
    const retried = await effectHandler.executeConfirmedEffect({
      voiceSessionId: SID,
      proposal,
      slot: {} as never,
      evidence: {} as never,
      grant: null,
    });

    expect(retried.resourceRef).toBe(first.resourceRef);
    expect(fakeDb.countOrders()).toBe(1);
    expect(fakeDb.getCommitted(first.resourceRef!)!.aggregateVersion).toBe(1);
  });

  it("rejects a confirm whose sealed qualification snapshot has gone stale instead of creating a stale order", async () => {
    const { repository } = makeRepositoryDouble();
    const fakeDb = createFakeVoiceDb({
      callRecordings: new Map([
        [CALL_ID, { recordingState: "bound", recordingId: "rec-1", recordingEvidenceRef: "chk-1" }],
      ]),
    });
    const ownedRepository = new OwnedMobilityRepository(fakeDb.db as never);
    const ownedMobility = createRealOwnedMobilityService(ownedRepository);
    const effectHandler = createVoiceBookingCreateEffectHandler({
      repository,
      ownedMobility,
      dbExecutor: fakeDb.db as never,
    });

    const payload = {
      bookingQualification: {
        resourceScopeId: SCOPE_ID,
        scopeVersion: 1,
        runtimeProfileCode: "ordinary_taxi",
        serviceProductCode: "taxi_realtime",
        requestedAt: new Date(Date.now() - 300_000).toISOString(),
        timeZone: "Asia/Taipei",
        timingMode: "on_demand",
        pickup: makeResolvedLocation({}),
        dropoff: makeResolvedLocation({}),
        serviceArea: {
          decision: "serviceable",
          serviceProductType: "taxi_realtime",
          evaluatedAt: new Date().toISOString(),
          stops: [],
          serviceAreaCodes: [],
          geometryVersionRefs: [],
          reasonCodes: [],
          reasonMessages: [],
        } as never,
        validatedAt: new Date(Date.now() - 300_000).toISOString(),
        // Already expired -- simulates a caller confirming long after the
        // prepare-time qualification window closed.
        validUntil: new Date(Date.now() - 60_000).toISOString(),
      },
      bookingRequirements: {
        passengerCount: 1,
        luggageCount: 0,
        luggageSize: "standard",
        requiredCapabilities: [],
        bookerContact: { name: "Voice Caller", phone: "0912345678" },
        passengerContact: { name: "Voice Caller", phone: "0912345678" },
        driverContactRole: "passenger",
        policyVersion: "scope-v1",
        validationReference: "ref-stale",
      },
    };
    const createdIntent = await repository.createOrGetTaskIntent({
      voiceSessionId: SID,
      taskRef: "task_stale",
      operationRef: "op_stale",
      action: "create_owned_order",
      effect: "create_booking",
    });
    const stored = await repository.createProposal({
      proposalRef: "prop_stale",
      voiceSessionId: SID,
      intentId: createdIntent.intentId,
      taskRef: "task_stale",
      operationRef: "op_stale",
      proposalVersion: 1,
      effect: "create_booking",
      resourceRefs: [],
      payload,
      payloadHash: "hash-stale",
      resourceVersions: {},
      policyVersion: "scope-v1",
      locationEvidenceRefs: [],
      authoritativeReadback: "...",
      readbackVersion: "v1",
      confirmationPurpose: "create_booking",
      expiresAt: payload.bookingQualification.validUntil,
    });

    await expect(
      effectHandler.executeConfirmedEffect({
        voiceSessionId: SID,
        proposal: {
          proposalRef: stored.proposalRef,
          operationRef: stored.operationRef,
          taskRef: stored.taskRef,
          effect: "create_booking",
          payloadHash: stored.payloadHash,
        } as never,
        slot: {} as never,
        evidence: {} as never,
        grant: null,
      }),
    ).rejects.toMatchObject({ code: "VOICE_QUALIFICATION_STALE" });
    expect(fakeDb.countOrders()).toBe(0);
  });

  it("rejects when the call recording has not been finalized", async () => {
    const { repository } = makeRepositoryDouble();
    const draft = makeRealDraftService(repository as unknown as VoiceBookingRepository);
    const fakeDb = createFakeVoiceDb(); // no bound recording for CALL_ID
    const ownedRepository = new OwnedMobilityRepository(fakeDb.db as never);
    const ownedMobility = createRealOwnedMobilityService(ownedRepository);
    const port = createVoiceBookingCreateToolPort({
      draft,
      locations: makeLocations(
        makeResolvedLocation({ selectedCandidateId: "cand-pickup" }),
        makeResolvedLocation({ selectedCandidateId: "cand-dropoff" }),
      ),
      repository,
      sessions: { async findAssertedCallerPhone() { return "0912345678"; } },
    });
    const effectHandler = createVoiceBookingCreateEffectHandler({
      repository,
      ownedMobility,
      dbExecutor: fakeDb.db as never,
    });

    const prepared = await port.prepareBooking(
      {
        pickup_location_ref: "locref_pickup",
        dropoff_location_ref: "locref_dropoff",
        timing: { mode: "on_demand" },
        passenger_count: 1,
      },
      makeCtx("exec-norecording-1"),
    );
    const proposalRef = prepared.data.proposal_ref as string;
    const stored = await repository.findProposalByRef(proposalRef);
    if (!stored) throw new Error("proposal missing");

    await expect(
      effectHandler.executeConfirmedEffect({
        voiceSessionId: SID,
        proposal: {
          proposalRef: stored.proposalRef,
          operationRef: stored.operationRef,
          taskRef: stored.taskRef,
          effect: "create_booking",
          payloadHash: stored.payloadHash,
        } as never,
        slot: {} as never,
        evidence: {} as never,
        grant: null,
      }),
    ).rejects.toMatchObject({ code: "VOICE_RECORDING_NOT_BOUND" });
    expect(fakeDb.countOrders()).toBe(0);
  });
});

describe("VCS-BOOK-001: existing passenger-app booking transaction regression", () => {
  it("never looks up a voice order id as a passenger ride owner (no shared id space)", async () => {
    const service = new PassengerBookingService(
      {
        async getBookingHistoryOwner() {
          throw new Error(
            "must not be called: the UUID-shape guard must reject a voice order id first",
          );
        },
      } as never,
      {} as never,
      {} as never,
      {} as never,
      undefined,
      {} as never,
    );

    await expect(
      service.assertRideOwner("passenger-1", "voice-cmd_abc123def456"),
    ).rejects.toMatchObject({ code: "PASSENGER_RIDE_NOT_FOUND" });
  });
});
