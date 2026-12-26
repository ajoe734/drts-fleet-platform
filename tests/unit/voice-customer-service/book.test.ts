import { describe, expect, it, vi } from "vitest";
import { EventEmitter } from "node:events";
import type {
  OwnedOrderRecord,
  TrustedExecutionContext,
  VoiceCapabilityTokenClaims,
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
import type {
  VoiceBookingRepository,
  VoiceIntentRecord,
  VoiceProposalRecord,
  VoiceQueryExecutor,
  VoiceSessionRecord,
} from "../../../apps/api/src/modules/voice-booking/voice-booking.repository";
import { VoiceDomainToolPorts } from "../../../apps/api/src/modules/voice-booking/voice-domain-tool-ports";
import { VoiceHandoffToolPorts } from "../../../apps/api/src/modules/voice-booking/voice-handoff-tool-ports";
import { PassengerBookingService } from "../../../apps/api/src/modules/passenger-app/booking/passenger-booking.service";

const SID = "vs-book-1";
const SCOPE_ID = "33333333-3333-4333-8333-333333333333";
const CALL_ID = "call_book_1";

function makeClaims(): VoiceCapabilityTokenClaims {
  return {
    iss: "drts_voice_capability_issuer",
    aud: "voice-tool-gateway",
    exp: Math.floor(Date.now() / 1000) + 300,
    iat: Math.floor(Date.now() / 1000),
    servicePrincipalId: "voice-worker-principal",
    voiceSessionId: SID,
    resourceScopeId: SCOPE_ID,
    routeProfileVersion: 1,
    leaseEpoch: 1,
    scopes: ["session_execute", "order_read_bound"],
  };
}

function makeTrusted(executionRef: string): TrustedExecutionContext {
  return {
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
    sourceUtteranceRefs: ["utt-1"],
    confirmationEvidenceRef: "utt-1",
    inputEpoch: 1,
    lastProcessedInputSequence: 1,
  };
}

function makeSession(
  overrides: Partial<VoiceSessionRecord> = {},
): VoiceSessionRecord {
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

function makeResolvedLocation(
  overrides: Partial<VoiceResolvedLocation> = {},
): VoiceResolvedLocation {
  return {
    rawText: "台北市大安區仁愛路四段",
    selectedCandidateId: "cand-pickup",
    entranceId: null,
    address: {
      address: "台北市大安區仁愛路四段",
      lat: 25.0338,
      lng: 121.5436,
      coordinateSource: "provider_candidate",
      geocodeConfidence: "exact",
      resolvedAt: new Date().toISOString(),
    },
    resolutionVersion: "provider:now",
    validUntil: new Date(Date.now() + 120_000).toISOString(),
    ...overrides,
  };
}

function makeRepositoryDouble(
  options: {
    session?: VoiceSessionRecord;
    pickup?: VoiceResolvedLocation;
    dropoff?: VoiceResolvedLocation;
    scopeVersion?: number;
  } = {},
) {
  const session = options.session ?? makeSession();
  const intents = new Map<string, VoiceIntentRecord>();
  const proposals = new Map<string, VoiceProposalRecord>();
  let scopeVersion = options.scopeVersion ?? 1;
  let pickupLoc =
    options.pickup ??
    makeResolvedLocation({
      rawText: "台北市大安區仁愛路四段",
      selectedCandidateId: "cand-pickup",
      address: {
        address: "台北市大安區仁愛路四段",
        lat: 25.0338,
        lng: 121.5436,
        coordinateSource: "provider_candidate",
        geocodeConfidence: "exact",
        resolvedAt: new Date().toISOString(),
      },
    });
  const dropoffLoc =
    options.dropoff ??
    makeResolvedLocation({
      rawText: "台北市信義區市府路1號",
      selectedCandidateId: "cand-dropoff",
      address: {
        address: "台北市信義區市府路1號",
        lat: 25.0375,
        lng: 121.5637,
        coordinateSource: "provider_candidate",
        geocodeConfidence: "exact",
        resolvedAt: new Date().toISOString(),
      },
    });

  const repository = {
    isEnabled: () => false,
    async findSessionById(id: string) {
      return id === session.voiceSessionId ? session : null;
    },
    async findResourceScopeById(id: string) {
      return id === SCOPE_ID
        ? {
            scopeId: SCOPE_ID,
            brandId: "brand-1",
            operatingUnitId: null,
            runtimeMapping: {
              runtimeProfileCode: "ordinary_taxi",
              serviceProductCode: "taxi_realtime",
            },
            grantedBy: "seed",
            status: "active",
            version: scopeVersion,
          }
        : null;
    },
    async findResolvedLocationByRef(_sid: string, locationRef: string) {
      if (locationRef === "locref_pickup") return pickupLoc;
      if (locationRef === "locref_dropoff") return dropoffLoc;
      return null;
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
        status: "drafting",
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
    bindIntentResource: vi.fn(async () => undefined),
    upsertCallResourceLink: vi.fn(async () => undefined),
    appendApplicationEvent: vi.fn(async () => undefined),
  };

  return {
    repository: repository as unknown as VoiceBookingRepository,
    proposals,
    intents,
    setScopeVersion(next: number) {
      scopeVersion = next;
    },
    setPickupLocation(next: VoiceResolvedLocation) {
      pickupLoc = next;
    },
  };
}

function makeRealDraftService(repository: VoiceBookingRepository) {
  const products = new ServiceProductService(new AuditNotificationService());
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
      return makeResolvedLocation({
        rawText: selection.rawText,
        selectedCandidateId: selection.candidateId,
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
  seed: {
    orders?: OwnedOrderRecord[];
    callRecordings?: Map<string, Record<string, unknown>>;
  } = {},
) {
  type Row = { aggregateVersion: number; record: OwnedOrderRecord };
  let committed = new Map<string, Row>(
    (seed.orders ?? []).map((o) => [
      o.orderId,
      { aggregateVersion: o.aggregateVersion ?? 1, record: structuredClone(o) },
    ]),
  );
  const callRecordings = seed.callRecordings ?? new Map();
  const commandReceipts = new Map<string, string>();
  let txState: Map<string, Row> | null = null;
  const savepoints = new Map<string, Map<string, Row>>();

  function cloneState(source: Map<string, Row>) {
    return new Map(
      [...source].map(([k, v]) => [
        k,
        {
          aggregateVersion: v.aggregateVersion,
          record: structuredClone(v.record),
        },
      ]),
    );
  }

  function activeState() {
    return txState ?? committed;
  }

  function execute(sql: string, params: unknown[] = []) {
    const normalized = sql.replace(/\s+/g, " ").trim();
    if (normalized === "BEGIN") {
      txState = cloneState(committed);
      savepoints.clear();
      return { rows: [] };
    }
    if (normalized === "COMMIT") {
      if (txState) committed = txState;
      txState = null;
      savepoints.clear();
      return { rows: [] };
    }
    if (normalized === "ROLLBACK") {
      txState = null;
      savepoints.clear();
      return { rows: [] };
    }
    if (normalized.startsWith("SAVEPOINT ")) {
      const name = normalized.slice("SAVEPOINT ".length).trim();
      savepoints.set(name, cloneState(activeState()));
      return { rows: [] };
    }
    if (normalized.startsWith("RELEASE SAVEPOINT ")) {
      const name = normalized.slice("RELEASE SAVEPOINT ".length).trim();
      savepoints.delete(name);
      return { rows: [] };
    }
    if (normalized.startsWith("ROLLBACK TO SAVEPOINT ")) {
      const name = normalized.slice("ROLLBACK TO SAVEPOINT ".length).trim();
      const saved = savepoints.get(name);
      if (saved && txState) txState = cloneState(saved);
      return { rows: [] };
    }
    if (normalized.startsWith("SET LOCAL")) return { rows: [] };
    if (normalized.startsWith("SELECT scope_id FROM voice.resource_scope")) {
      return { rows: [{ scope_id: params[0] }] };
    }
    if (normalized.startsWith("INSERT INTO ops.phase1_owned_orders")) {
      const orderId = params[0] as string;
      const recordJson = params[14] as string;
      const parsed = JSON.parse(recordJson) as OwnedOrderRecord & {
        voiceIntentId?: string | null;
      };
      const state = activeState();
      if (state.has(orderId)) return { rows: [] };
      const duplicateVoiceLink = [...state.values()].find(
        ({ record }) =>
          parsed.voiceIntentId &&
          (record as OwnedOrderRecord & { voiceIntentId?: string })
            .voiceIntentId === parsed.voiceIntentId,
      );
      if (duplicateVoiceLink) {
        const pgErr = Object.assign(new Error("duplicate voice_intent_id"), {
          code: "23505",
          constraint: "idx_owned_orders_voice_intent",
        });
        throw pgErr;
      }
      state.set(orderId, {
        aggregateVersion: 1,
        record: parsed,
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
    if (
      normalized.startsWith("SELECT record FROM ops.phase1_owned_orders WHERE ($1::uuid")
    ) {
      const intentId = params[0] as string | null;
      const callId = params[1] as string | null;
      const match = [...activeState().values()].find(
        ({ record }) =>
          (intentId &&
            (record as OwnedOrderRecord & { voiceIntentId?: string })
              .voiceIntentId === intentId) ||
          (callId && record.callId === callId),
      );
      return match ? { rows: [{ record: structuredClone(match.record) }] } : { rows: [] };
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
    if (normalized.startsWith("INSERT INTO voice.command_receipt")) {
      const commandId = String(params[0]);
      const key = `${params[1]}:${params[2]}:${params[3]}`;
      if (commandReceipts.has(key)) return { rows: [] };
      commandReceipts.set(key, commandId);
      return { rows: [{ command_id: commandId }] };
    }
    if (normalized.startsWith("SELECT command_id FROM voice.command_receipt")) {
      const key = `${params[1]}:${params[2]}:${params[0]}`;
      const existing = commandReceipts.get(key);
      return existing ? { rows: [{ command_id: existing }] } : { rows: [] };
    }
    if (normalized.startsWith("INSERT INTO voice.booking_audit_intent")) {
      return { rows: [] };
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
    listOrders() {
      return [...committed.values()].map((r) => r.record);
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

function makeBookPorts(options: {
  repository: VoiceBookingRepository;
  proposals: Map<string, VoiceProposalRecord>;
  drafts: VoiceBookingDraftService;
  ownedMobility?: OwnedMobilityService;
  assertedCallerPhone?: string | null;
  txExecutor?: VoiceQueryExecutor;
}) {
  const confirmation = {
    respondToProposalConfirmation: vi.fn(
      async (input: {
        proposalRef: string;
        onConfirmed: (
          tx: VoiceQueryExecutor,
          proposal: VoiceProposalRecord,
          confirmationId: string,
        ) => Promise<void>;
      }) => {
        const stored = options.proposals.get(input.proposalRef)!;
        const tx = (options.txExecutor ?? {
          query: vi.fn(async () => ({
            command: "SELECT",
            oid: 0,
            fields: [],
            rows: [],
            rowCount: 0,
          })),
        }) as unknown as VoiceQueryExecutor;
        await input.onConfirmed(tx, stored, "conf-book-1");
        return {
          ok: true as const,
          status: "accepted" as const,
          confirmationId: "conf-book-1",
          proposal: stored,
          idempotentReplay: false,
        };
      },
    ),
  };

  const ports = new VoiceDomainToolPorts(
    new VoiceHandoffToolPorts(options.repository, {} as never),
    undefined,
    undefined,
    {
      sessions: {} as never,
      sessionRepository: {
        findAssertedCallerPhone: vi.fn(async () =>
          options.assertedCallerPhone === undefined
            ? "0912345678"
            : options.assertedCallerPhone,
        ),
      } as never,
      repository: options.repository,
      contacts: {} as never,
      drafts: options.drafts,
      confirmation: confirmation as never,
      credential: "cred",
      commands: { enqueue: vi.fn(async () => undefined) } as never,
    },
    undefined,
    undefined,
    {
      ...(options.ownedMobility
        ? { ownedMobility: options.ownedMobility }
        : {}),
    },
  );

  const run = (
    name: Parameters<VoiceDomainToolPorts["executeToolCall"]>[0]["name"],
    args: Record<string, unknown>,
    execRef: string,
  ) =>
    ports.executeToolCall({ name, args } as never, {
      claims: makeClaims(),
      trustedContext: makeTrusted(execRef),
      authorizedOrderIds: [],
      verifiedCallScope: {
        lineBindingId: "line-1",
        resourceScope: {
          brandId: "brand-1",
          runtimeMapping: {
            runtimeProfileCode: "ordinary_taxi",
            serviceProductCode: "taxi_realtime",
          },
        },
      },
      signal: new AbortController().signal,
    });

  return { ports, run };
}

describe("VCS-BOOK-001: VoiceDomainToolPorts prepare_booking never creates an order", () => {
  it("builds an on_demand proposal from resolved stops without mutating any order", async () => {
    const { repository, proposals } = makeRepositoryDouble();
    const createVoiceOrder = vi.fn();
    const { run } = makeBookPorts({
      repository,
      proposals,
      drafts: makeRealDraftService(repository),
      ownedMobility: { createVoiceOrder } as unknown as OwnedMobilityService,
    });

    const result = await run(
      "prepare_booking",
      {
        pickup_location_ref: "locref_pickup",
        dropoff_location_ref: "locref_dropoff",
        timing: { mode: "on_demand" },
        passenger_count: 1,
      },
      "exec-prepare-1",
    );

    expect(result.outcome).toBe("ok");
    expect(result.data.effect).toBe("create_booking");
    expect(result.suggested_next_actions).toContain("present_confirmation");
    expect(createVoiceOrder).not.toHaveBeenCalled();
  });

  it("asks for the pickup time again, without a proposal, outside 5 minutes to 30 days", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const nowMs = Date.parse("2026-12-26T01:00:00.000Z");
      vi.setSystemTime(nowMs);
      const { repository, proposals } = makeRepositoryDouble();
      const { run } = makeBookPorts({
        repository,
        proposals,
        drafts: makeRealDraftService(repository),
        ownedMobility: {
          createVoiceOrder: vi.fn(),
        } as unknown as OwnedMobilityService,
      });
      const prepareAt = (pickupMs: number) =>
        run(
          "prepare_booking",
          {
            pickup_location_ref: "locref_pickup",
            dropoff_location_ref: "locref_dropoff",
            timing: {
              mode: "scheduled",
              pickup_at: new Date(pickupMs).toISOString(),
              time_zone: "Asia/Taipei",
            },
            passenger_count: 1,
          },
          `exec-time-${pickupMs}`,
        );
      const first = nowMs + 5 * 60_000;
      const last = nowMs + 30 * 24 * 60 * 60_000;

      for (const bad of [nowMs - 60_000, first, last + 1]) {
        const result = await prepareAt(bad);
        expect(result.outcome).toBe("rejected");
        expect(result.error_code).toBe("PICKUP_NOT_SERVICEABLE");
        expect(result.data).toEqual({
          reason: "pickup_time_out_of_range",
          current_time: "2026-12-26T09:00:00+08:00",
        });
        expect(result.error_message).toContain(
          "請重新詢問乘客上車的日期與時間",
        );
      }
      expect(proposals.size).toBe(0);

      for (const good of [first + 1, last]) {
        const result = await prepareAt(good);
        expect(result.outcome, result.error_message).toBe("ok");
      }
      expect(proposals.size).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("rejects with LOCATION_AMBIGUOUS and resolve_location suggestion when a location ref has not been resolved", async () => {
    const { repository, proposals } = makeRepositoryDouble();
    const { run } = makeBookPorts({
      repository,
      proposals,
      drafts: makeRealDraftService(repository),
    });

    const result = await run(
      "prepare_booking",
      {
        pickup_location_ref: "locref_unknown",
        dropoff_location_ref: "locref_dropoff",
        timing: { mode: "on_demand" },
        passenger_count: 1,
      },
      "exec-prepare-2",
    );

    expect(result.outcome).toBe("rejected");
    expect(result.error_code).toBe("LOCATION_AMBIGUOUS");
    expect(result.suggested_next_actions).toContain("resolve_location");
  });

  it("rejects confirm with CAPABILITY_UNAVAILABLE and request_handoff, creating zero orders, when qualification requires handoff", async () => {
    const { repository, proposals } = makeRepositoryDouble();
    const fakeDb = createFakeVoiceDb();
    const ownedRepository = new OwnedMobilityRepository(fakeDb.db as never);
    const ownedMobility = createRealOwnedMobilityService(ownedRepository);
    const drafts = {
      qualifyResolved: vi.fn(async () => {
        throw new ApiRequestError(
          409,
          "VOICE_PRODUCT_HANDOFF_REQUIRED",
          "This runtime requires its dedicated operator.",
        );
      }),
    } as unknown as VoiceBookingDraftService;
    const { run } = makeBookPorts({
      repository,
      proposals,
      drafts,
      ownedMobility,
      txExecutor: fakeDb.db as unknown as VoiceQueryExecutor,
    });

    const prep = await run(
      "prepare_booking",
      {
        pickup_location_ref: "locref_pickup",
        dropoff_location_ref: "locref_dropoff",
        timing: { mode: "on_demand" },
        passenger_count: 1,
      },
      "exec-prepare-3",
    );
    expect(prep.outcome).toBe("ok");

    const confirmed = await run(
      "respond_to_confirmation",
      { proposal_ref: String(prep.data.proposal_ref), decision: "confirm" },
      "exec-confirm-3",
    );
    expect(confirmed.outcome).toBe("rejected");
    expect(confirmed.error_code).toBe("CAPABILITY_UNAVAILABLE");
    expect(confirmed.suggested_next_actions).toContain("request_handoff");
    expect(fakeDb.countOrders()).toBe(0);
  });

  it("rejects confirm with IDENTITY_REQUIRED without a dialable asserted caller phone", async () => {
    const { repository, proposals } = makeRepositoryDouble();
    const fakeDb = createFakeVoiceDb();
    const ownedRepository = new OwnedMobilityRepository(fakeDb.db as never);
    const ownedMobility = createRealOwnedMobilityService(ownedRepository);
    const { run } = makeBookPorts({
      repository,
      proposals,
      drafts: makeRealDraftService(repository),
      ownedMobility,
      assertedCallerPhone: null,
      txExecutor: fakeDb.db as unknown as VoiceQueryExecutor,
    });

    const prep = await run(
      "prepare_booking",
      {
        pickup_location_ref: "locref_pickup",
        dropoff_location_ref: "locref_dropoff",
        timing: { mode: "on_demand" },
        passenger_count: 1,
      },
      "exec-prepare-4",
    );
    expect(prep.outcome).toBe("ok");

    const confirm = await run(
      "respond_to_confirmation",
      { proposal_ref: String(prep.data.proposal_ref), decision: "confirm" },
      "exec-confirm-4",
    );
    expect(confirm.outcome).toBe("rejected");
    expect(confirm.error_code).toBe("IDENTITY_REQUIRED");
    expect(fakeDb.countOrders()).toBe(0);
  });
});

describe("VCS-BOOK-001: VoiceDomainToolPorts create_booking confirms through the real qualification + repository path", () => {
  it("creates one immediate order and one independent scheduled order via the real create/qualification/repository seam", async () => {
    const { repository, proposals } = makeRepositoryDouble();
    const draft = makeRealDraftService(repository);
    const fakeDb = createFakeVoiceDb({
      callRecordings: new Map([
        [
          CALL_ID,
          {
            recordingState: "bound",
            recordingId: "rec-1",
            recordingEvidenceRef: "chk-1",
          },
        ],
      ]),
    });
    const ownedRepository = new OwnedMobilityRepository(fakeDb.db as never);
    const ownedMobility = createRealOwnedMobilityService(ownedRepository);
    const { run } = makeBookPorts({
      repository,
      proposals,
      drafts: draft,
      ownedMobility,
      txExecutor: fakeDb.db as unknown as VoiceQueryExecutor,
    });

    async function bookOneLeg(
      executionRef: string,
      timing:
        | { mode: "on_demand" }
        | { mode: "scheduled"; pickup_at: string; time_zone: "Asia/Taipei" },
    ) {
      const prepared = await run(
        "prepare_booking",
        {
          pickup_location_ref: "locref_pickup",
          dropoff_location_ref: "locref_dropoff",
          timing,
          passenger_count: 1,
        },
        executionRef,
      );
      expect(prepared.outcome).toBe("ok");
      const confirmed = await run(
        "respond_to_confirmation",
        {
          proposal_ref: String(prepared.data.proposal_ref),
          decision: "confirm",
        },
        `${executionRef}-confirm`,
      );
      expect(confirmed.outcome).toBe("ok");
      return confirmed;
    }

    const immediate = await bookOneLeg("exec-create-1", { mode: "on_demand" });
    const pickupMs = Date.now() + 3_600_000;
    const scheduled = await bookOneLeg("exec-create-2", {
      mode: "scheduled",
      pickup_at: new Date(pickupMs).toISOString(),
      time_zone: "Asia/Taipei",
    });

    const immediateOrderId = String(immediate.data.booking_ref);
    const scheduledOrderId = String(scheduled.data.booking_ref);
    expect(immediateOrderId).not.toBe(scheduledOrderId);
    expect(fakeDb.countOrders()).toBe(2);

    const immediateOrder = fakeDb.getCommitted(immediateOrderId)!.record;
    const scheduledOrder = fakeDb.getCommitted(scheduledOrderId)!.record;
    expect(immediateOrder.dispatchSemantics).toBe("realtime");
    expect(immediateOrder.orderDomain).toBe("owned");
    expect(immediateOrder.orderSource).toBe("phone");
    expect(immediateOrder.serviceBucket).toBe("standard_taxi");
    expect(scheduledOrder.dispatchSemantics).toBe("reservation");
    expect(scheduledOrder.timingMode).toBe("scheduled");
    expect(immediateOrder.modifiableUntil).toBeNull();
    expect(immediateOrder.cancelableUntil).toBeNull();
    const deadline = new Date(pickupMs - 30 * 60_000).toISOString();
    expect(scheduledOrder.modifiableUntil).toBe(deadline);
    expect(scheduledOrder.cancelableUntil).toBe(deadline);
  });

  it("treats a retried confirm (after a timeout / VOICE_ORDER_DUPLICATE_LINK) as idempotent instead of creating a second order", async () => {
    const { repository, proposals } = makeRepositoryDouble();
    const draft = makeRealDraftService(repository);
    const fakeDb = createFakeVoiceDb({
      callRecordings: new Map([
        [
          CALL_ID,
          {
            recordingState: "bound",
            recordingId: "rec-1",
            recordingEvidenceRef: "chk-1",
          },
        ],
      ]),
    });
    const ownedRepository = new OwnedMobilityRepository(fakeDb.db as never);
    const ownedMobility = createRealOwnedMobilityService(ownedRepository);
    const { run } = makeBookPorts({
      repository,
      proposals,
      drafts: draft,
      ownedMobility,
      txExecutor: fakeDb.db as unknown as VoiceQueryExecutor,
    });

    const prepared = await run(
      "prepare_booking",
      {
        pickup_location_ref: "locref_pickup",
        dropoff_location_ref: "locref_dropoff",
        timing: { mode: "on_demand" },
        passenger_count: 1,
      },
      "exec-retry-1",
    );
    expect(prepared.outcome).toBe("ok");
    const proposalRef = String(prepared.data.proposal_ref);

    const first = await run(
      "respond_to_confirmation",
      { proposal_ref: proposalRef, decision: "confirm" },
      "exec-retry-confirm-1",
    );
    const retried = await run(
      "respond_to_confirmation",
      { proposal_ref: proposalRef, decision: "confirm" },
      "exec-retry-confirm-2",
    );

    expect(first.outcome).toBe("ok");
    expect(retried.outcome).toBe("ok");
    expect(retried.data.booking_ref).toBe(first.data.booking_ref);
    expect(fakeDb.countOrders()).toBe(1);
    expect(
      fakeDb.getCommitted(String(first.data.booking_ref))!.aggregateVersion,
    ).toBe(1);
  });

  it("rejects a confirm whose sealed qualification snapshot or scope version has gone stale instead of creating a stale order", async () => {
    const { repository, proposals, setScopeVersion } = makeRepositoryDouble();
    const draft = makeRealDraftService(repository);
    const fakeDb = createFakeVoiceDb({
      callRecordings: new Map([
        [
          CALL_ID,
          {
            recordingState: "bound",
            recordingId: "rec-1",
            recordingEvidenceRef: "chk-1",
          },
        ],
      ]),
    });
    const ownedRepository = new OwnedMobilityRepository(fakeDb.db as never);
    const ownedMobility = createRealOwnedMobilityService(ownedRepository);
    const { run } = makeBookPorts({
      repository,
      proposals,
      drafts: draft,
      ownedMobility,
      txExecutor: fakeDb.db as unknown as VoiceQueryExecutor,
    });

    const prepared = await run(
      "prepare_booking",
      {
        pickup_location_ref: "locref_pickup",
        dropoff_location_ref: "locref_dropoff",
        timing: { mode: "on_demand" },
        passenger_count: 1,
      },
      "exec-stale-1",
    );
    expect(prepared.outcome).toBe("ok");

    // Scope version advances between prepare and confirm -> confirm-time requalification must reject.
    setScopeVersion(2);

    await expect(
      run(
        "respond_to_confirmation",
        {
          proposal_ref: String(prepared.data.proposal_ref),
          decision: "confirm",
        },
        "exec-stale-confirm",
      ),
    ).rejects.toMatchObject({ code: "VOICE_QUALIFICATION_STALE" });
    expect(fakeDb.countOrders()).toBe(0);
  });

  it("records recording_pending when call recording is unfinalized and binds recording_bound when finalized", async () => {
    // Leg 1: unfinalized call recording -> order created with recordingId=null and complianceFlags=['recording_pending']
    const fakeDbPending = createFakeVoiceDb();
    const ownedPending = createRealOwnedMobilityService(
      new OwnedMobilityRepository(fakeDbPending.db as never),
    );
    const repo1 = makeRepositoryDouble();
    const ports1 = makeBookPorts({
      repository: repo1.repository,
      proposals: repo1.proposals,
      drafts: makeRealDraftService(repo1.repository),
      ownedMobility: ownedPending,
      txExecutor: fakeDbPending.db as unknown as VoiceQueryExecutor,
    });
    const prepPending = await ports1.run(
      "prepare_booking",
      {
        pickup_location_ref: "locref_pickup",
        dropoff_location_ref: "locref_dropoff",
        timing: { mode: "on_demand" },
        passenger_count: 1,
      },
      "exec-rec-pending",
    );
    const confirmPending = await ports1.run(
      "respond_to_confirmation",
      {
        proposal_ref: String(prepPending.data.proposal_ref),
        decision: "confirm",
      },
      "exec-rec-pending-confirm",
    );
    expect(confirmPending.outcome).toBe("ok");
    const pendingOrder = fakeDbPending.getCommitted(
      String(confirmPending.data.booking_ref),
    )!.record;
    expect(pendingOrder.recordingId).toBeNull();
    expect(pendingOrder.complianceFlags).toEqual(["recording_pending"]);

    // Leg 2: finalized call recording -> order binds recordingId, recordingEvidenceRef, complianceFlags=['recording_bound']
    const fakeDbBound = createFakeVoiceDb({
      callRecordings: new Map([
        [
          CALL_ID,
          {
            recordingState: "bound",
            recordingId: "rec-final-1",
            recordingEvidenceRef: "chk-final-1",
          },
        ],
      ]),
    });
    const ownedBound = createRealOwnedMobilityService(
      new OwnedMobilityRepository(fakeDbBound.db as never),
    );
    const repo2 = makeRepositoryDouble();
    const ports2 = makeBookPorts({
      repository: repo2.repository,
      proposals: repo2.proposals,
      drafts: makeRealDraftService(repo2.repository),
      ownedMobility: ownedBound,
      txExecutor: fakeDbBound.db as unknown as VoiceQueryExecutor,
    });
    const prepBound = await ports2.run(
      "prepare_booking",
      {
        pickup_location_ref: "locref_pickup",
        dropoff_location_ref: "locref_dropoff",
        timing: { mode: "on_demand" },
        passenger_count: 1,
      },
      "exec-rec-bound",
    );
    const confirmBound = await ports2.run(
      "respond_to_confirmation",
      {
        proposal_ref: String(prepBound.data.proposal_ref),
        decision: "confirm",
      },
      "exec-rec-bound-confirm",
    );
    expect(confirmBound.outcome).toBe("ok");
    const boundOrder = fakeDbBound.getCommitted(
      String(confirmBound.data.booking_ref),
    )!.record as OwnedOrderRecord & { recordingEvidenceRef?: string };
    expect(boundOrder.recordingId).toBe("rec-final-1");
    expect(boundOrder.recordingEvidenceRef).toBe("chk-final-1");
    expect(boundOrder.complianceFlags).toEqual(["recording_bound"]);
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
