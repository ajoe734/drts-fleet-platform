import { describe, expect, it, vi } from "vitest";
import { EventEmitter } from "node:events";
import type {
  BookingQualification,
  BookingRequirements,
  DispatchAssignmentRecord,
  DriverTaskRecord,
  OwnedOrderRecord,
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
import { applyVoiceBookingQualification } from "../../../apps/api/src/modules/owned-mobility/voice-booking-qualification";
import { prepareVoiceOrder } from "../../../apps/api/src/modules/owned-mobility/voice-order-preparation";
import { buildVoiceBookingResultSmsBody } from "../../../apps/api/src/modules/voice-booking/voice-booking-result-sms";

/**
 * VCS-ORDERCORE-001 -- exercises the real OwnedMobility prepare/commit seam
 * (`createVoiceOrder`, `commitVoiceOrderMutation`, `cancelOwnedOrder`) that
 * BOOK/CHANGE/QUERY reuse for voice-originated ordinary taxi orders, per
 * docs/03-runbooks/target-voice-customer-service-execution-tasks.md#vcs-ordercore-001.
 * Qualification, repository CAS and cancellation logic are the real classes;
 * only the Postgres wire protocol is faked (mirrors the pattern used in
 * tests/unit/owned-mobility.test.ts).
 */

const SCOPE_ID = "22222222-2222-4222-8222-222222222222";

function makeServiceArea(): BookingQualification["serviceArea"] {
  return {
    decision: "serviceable",
    serviceProductType: "taxi_realtime",
    evaluatedAt: new Date().toISOString(),
    stops: [
      {
        kind: "pickup",
        location: { lat: 25.0478, lng: 121.5191 },
        serviceAreaCodes: ["taipei-metro"],
        policyCodes: [],
        geometryVersionRefs: ["v1"],
        decision: "serviceable",
        reasonCodes: [],
        reasonMessages: [],
      },
      {
        kind: "dropoff",
        location: { lat: 25.0375, lng: 121.5637 },
        serviceAreaCodes: ["taipei-metro"],
        policyCodes: [],
        geometryVersionRefs: ["v1"],
        decision: "serviceable",
        reasonCodes: [],
        reasonMessages: [],
      },
    ],
    serviceAreaCodes: ["taipei-metro"],
    geometryVersionRefs: ["v1"],
    reasonCodes: [],
    reasonMessages: [],
  } as BookingQualification["serviceArea"];
}

function makeBookingRequirements(): BookingRequirements {
  return {
    passengerCount: 1,
    luggageCount: 0,
    luggageSize: "standard",
    requiredCapabilities: [],
    bookerContact: { name: "Voice Caller", phone: "0912345678" },
    passengerContact: { name: "Voice Caller", phone: "0912345678" },
    driverContactRole: "passenger",
    policyVersion: "scope-v1",
    validationReference: "prop_init",
  };
}

function makeQualification(
  overrides: Partial<BookingQualification> = {},
): BookingQualification {
  return {
    resourceScopeId: SCOPE_ID,
    scopeVersion: 1,
    runtimeProfileCode: "ordinary_taxi",
    serviceProductCode: "taxi_realtime",
    requestedAt: new Date().toISOString(),
    timeZone: "Asia/Taipei",
    timingMode: "on_demand",
    pickup: {
      address: { address: "台北車站東三門", lat: 25.0478, lng: 121.5191 },
    } as BookingQualification["pickup"],
    dropoff: {
      address: { address: "台北市信義區市府路1號", lat: 25.0375, lng: 121.5637 },
    } as BookingQualification["dropoff"],
    serviceArea: makeServiceArea(),
    validatedAt: new Date().toISOString(),
    validUntil: new Date(Date.now() + 180_000).toISOString(),
    ...overrides,
  };
}

function makeOrderForQualification(
  overrides: Partial<OwnedOrderRecord> = {},
): OwnedOrderRecord {
  const now = new Date().toISOString();
  return {
    orderId: overrides.orderId ?? `voice-${Math.random().toString(36).slice(2)}`,
    orderNo: "VOICE-TEST",
    orderDomain: "owned",
    orderSource: "phone",
    serviceBucket: "standard_taxi",
    dispatchSemantics: "realtime",
    businessDispatchSubtype: null,
    runtimeProfileCode: null,
    serviceProductCode: null,
    timingMode: undefined,
    tenantId: null,
    partnerId: null,
    partnerProgramId: null,
    partnerEntrySlug: null,
    eligibilityVerificationId: null,
    issuerAuthorizationRef: null,
    passengerDisclosure: null,
    status: "ready_for_dispatch",
    aggregateVersion: 1,
    pickup: { address: "台北車站東三門", lat: 25.0478, lng: 121.5191 },
    dropoff: { address: "台北市信義區市府路1號", lat: 25.0375, lng: 121.5637 },
    passenger: { name: "Voice Caller", phone: "0912345678" },
    bookingId: null,
    bookingType: null,
    etaSnapshot: null,
    callId: "call_ordercore_1",
    recordingId: null,
    reservationWindowStart: null,
    reservationWindowEnd: null,
    recurrenceRule: null,
    modifiableUntil: null,
    cancelableUntil: null,
    bookedBy: null,
    onsiteContact: null,
    costCenter: null,
    vehiclePreference: null,
    benefitReference: null,
    direction: null,
    flightNo: null,
    terminal: null,
    luggageCount: 0,
    notes: null,
    fixedPrice: false,
    quotedFare: null,
    quotedFareSource: null,
    quotedFareRuleVersion: null,
    manualFareOverride: null,
    exceptionHold: null,
    proofRequirements: {
      minPhotoCount: 0,
      signoffRequired: false,
      expenseProofRequired: false,
    },
    approvalState: "not_required",
    approvalRequestIds: [],
    complianceFlags: [],
    cancelledAt: null,
    cancelReason: null,
    reservationHoldStatus: "none",
    reservationHoldId: null,
    reservationHoldExpiresAt: null,
    dispatchAttemptCount: 0,
    lastDispatchFailureReason: null,
    noSupplyEscalation: null,
    dispatchTimeout: null,
    createdAt: now,
    updatedAt: now,
    bookingRequirements: makeBookingRequirements(),
    ...overrides,
  } as OwnedOrderRecord;
}

function createAssignedCancellationFixture() {
  const seed = makeOrderForQualification({
    status: "assigned",
    aggregateVersion: 7,
  });
  const links = {
    orderId: seed.orderId,
    assignmentId: "assignment-1",
    dispatchJobId: "job-1",
    taskId: "task-1",
    driverId: "driver-1",
    vehicleId: "vehicle-1",
  };
  const assignment: DispatchAssignmentRecord = {
    ...links,
    status: "assigned",
    assignmentType: "metered",
    acceptedAt: null,
    rejectedAt: null,
    rejectReasonCode: null,
    createdAt: seed.createdAt,
    updatedAt: seed.updatedAt,
  };
  const task: DriverTaskRecord = {
    ...links,
    status: "pending_acceptance",
    sourcePlatform: null,
    routeProvided: false,
    waypoints: [],
    acceptedAt: null,
    departedAt: null,
    arrivedPickupAt: null,
    startedAt: null,
    completedAt: null,
    actualDistanceKm: null,
    actualDurationSec: null,
    fare: null,
    proof: null,
  };
  const dispatch = { assignment, task };
  const fakeDb = createFakeOwnedOrdersDb([seed], dispatch);
  const repository = new OwnedMobilityRepository(fakeDb.db as never);
  const service = createRealOwnedMobilityService(repository);
  return { seed, dispatch, fakeDb, repository, service };
}

/** Minimal Postgres stand-in for order CAS and cancellation reads. */
function createFakeOwnedOrdersDb(
  seed: OwnedOrderRecord[] = [],
  dispatch?: { assignment: DispatchAssignmentRecord; task: DriverTaskRecord },
) {
  type Row = { aggregateVersion: number; record: OwnedOrderRecord };
  let committed = new Map<string, Row>(
    seed.map((o) => [
      o.orderId,
      { aggregateVersion: o.aggregateVersion ?? 1, record: structuredClone(o) },
    ]),
  );
  let txState: Map<string, Row> | null = null;
  // Keep attempted writes observable even if a CAS misses or a transaction rolls back.
  const statements: string[] = [];

  function activeState() {
    return txState ?? committed;
  }

  function execute(sql: string, params: unknown[] = []) {
    const normalized = sql.replace(/\s+/g, " ").trim();
    statements.push(normalized);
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
    // Cancellation tests let the outer transaction own commit or rollback.
    if (
      /^(SAVEPOINT|RELEASE SAVEPOINT|ROLLBACK TO SAVEPOINT) sp_voice_/.test(
        normalized,
      )
    )
      return { rows: [] };
    if (normalized.includes("FROM ops.phase1_dispatch_assignments")) {
      const assignment =
        dispatch && dispatch.assignment.orderId === params[0]
          ? dispatch.assignment
          : undefined;
      if (normalized.startsWith("SELECT count(*)"))
        return { rows: [{ count: assignment ? "1" : "0" }] };
      if (!assignment) return { rows: [] };
      return {
        rows: [
          normalized.startsWith("SELECT assignment_id")
            ? { assignment_id: assignment.assignmentId }
            : { record: structuredClone(assignment) },
        ],
      };
    }
    if (normalized.includes("FROM ops.phase1_driver_tasks")) {
      const task = dispatch?.task;
      return {
        rows:
          task && task.assignmentId === params[0]
            ? [{ record: structuredClone(task) }]
            : [],
      };
    }
    if (
      normalized.includes("FROM ops.phase1_dispatch_jobs") ||
      normalized.startsWith("INSERT INTO ops.phase1_dispatch_trace_logs")
    )
      return { rows: [] };
    if (normalized.startsWith("INSERT INTO ops.phase1_owned_orders")) {
      if (normalized.includes("DO UPDATE"))
        throw new Error("cancellation must not upsert the order");
      const orderId = params[0] as string;
      const recordJson = params[14] as string;
      const state = activeState();
      if (state.has(orderId)) return { rows: [] }; // ON CONFLICT ... DO NOTHING
      state.set(orderId, {
        aggregateVersion: 1,
        record: JSON.parse(recordJson) as OwnedOrderRecord,
      });
      return { rows: [{ aggregate_version: 1 }] };
    }
    if (normalized.startsWith("SELECT record FROM ops.phase1_owned_orders")) {
      const row = activeState().get(params[0] as string);
      return { rows: row ? [{ record: structuredClone(row.record) }] : [] };
    }
    if (
      normalized.startsWith("SELECT record, aggregate_version") &&
      normalized.endsWith("FOR UPDATE")
    ) {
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
    if (normalized.startsWith("UPDATE ops.phase1_owned_orders SET")) {
      const orderId = params[0] as string;
      const recordJson = params[13] as string;
      const expectedVersion = params[14] as number;
      const state = activeState();
      const row = state.get(orderId);
      if (!row || row.aggregateVersion !== expectedVersion) return { rows: [] };
      // V0089 derives the stored version from the written JSON.
      const record = JSON.parse(recordJson) as OwnedOrderRecord;
      const nextVersion = record.aggregateVersion ?? 1;
      state.set(orderId, { aggregateVersion: nextVersion, record });
      return { rows: [{ aggregate_version: nextVersion }] };
    }
    throw new Error(`createFakeOwnedOrdersDb: unhandled SQL: ${normalized}`);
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
    statements,
    get writes() {
      return statements.filter((sql) =>
        /^(INSERT|UPDATE|DELETE|MERGE)\b/i.test(sql),
      );
    },
    setStatusDirectly(orderId: string, status: OwnedOrderRecord["status"]) {
      const row = committed.get(orderId);
      if (!row) throw new Error(`No committed row for ${orderId}`);
      row.record.status = status;
    },
    /** Simulates the stored aggregate_version having already moved past
     * what the in-flight transaction's FOR UPDATE read, so its CAS write's
     * WHERE clause no longer matches -- mutates whichever map the
     * transaction is currently reading/writing through. */
    bumpVersionDirectly(orderId: string) {
      const state = activeState();
      const row = state.get(orderId);
      if (!row) throw new Error(`No committed row for ${orderId}`);
      state.set(orderId, {
        aggregateVersion: row.aggregateVersion + 1,
        record: row.record,
      });
    },
    getCommitted(orderId: string) {
      return committed.get(orderId) ?? null;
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

describe("VCS-ORDERCORE-001: voice-order-preparation.ts derives dispatchSemantics from the snapshot", () => {
  it("builds a realtime order for an on_demand qualification snapshot", () => {
    const prepared = prepareVoiceOrder({
      commandId: "cmd_1",
      callId: "call_1",
      intentId: "intent_1",
      resourceScopeId: SCOPE_ID,
      confirmationId: "conf_1",
      recordingId: "rec_1",
      checkpointId: "chk_1",
      actorId: "actor_1",
      snapshotHash: "hash_1",
      snapshot: {
        bookingQualification: makeQualification({ timingMode: "on_demand" }),
        bookingRequirements: makeBookingRequirements(),
      },
    });
    expect(prepared.dispatchSemantics).toBe("realtime");
    expect(prepared.timingMode).toBe("on_demand");
    expect(prepared.runtimeProfileCode).toBe("ordinary_taxi");
    expect(prepared.reservationHoldStatus).toBe("none");
    expect(prepared.reservationHoldId).toBeNull();
    expect(prepared.reservationHoldExpiresAt).toBeNull();
    expect(prepared.reservationWindowStart).toBeNull();
    expect(prepared.reservationWindowEnd).toBeNull();
    expect(prepared.modifiableUntil).toBeNull();
    expect(prepared.cancelableUntil).toBeNull();
  });

  it("builds a reservation order for a scheduled qualification snapshot instead of throwing VOICE_PRODUCT_HANDOFF_REQUIRED", () => {
    // Before the fix this hardcoded dispatchSemantics: "realtime" regardless
    // of the snapshot, so every scheduled booking failed
    // applyVoiceBookingQualification's isScheduledReservation branch.
    const requestedAt = new Date(Date.now() + 3600_000).toISOString();
    const prepared = prepareVoiceOrder({
      commandId: "cmd_2",
      callId: "call_2",
      intentId: "intent_2",
      resourceScopeId: SCOPE_ID,
      confirmationId: "conf_2",
      recordingId: "rec_2",
      checkpointId: "chk_2",
      actorId: "actor_2",
      snapshotHash: "hash_2",
      snapshot: {
        bookingQualification: makeQualification({
          timingMode: "scheduled",
          serviceProductCode: "taxi_reservation",
          requestedAt,
        }),
        bookingRequirements: makeBookingRequirements(),
      },
    });
    expect(prepared.dispatchSemantics).toBe("reservation");
    expect(prepared.timingMode).toBe("scheduled");
    expect(prepared.serviceProductCode).toBe("taxi_reservation");
    expect(prepared.reservationHoldStatus).toBe("requested");
    expect(prepared.reservationHoldId).toEqual(expect.any(String));
    expect(prepared.reservationHoldId?.length).toBeGreaterThan(0);
    expect(prepared.reservationWindowStart).toBe(requestedAt);
    expect(prepared.reservationWindowEnd).toBe(
      new Date(Date.parse(requestedAt) + 30 * 60_000).toISOString(),
    );
    expect(prepared.reservationHoldExpiresAt).toBe(
      prepared.reservationWindowEnd,
    );
    const deadline = new Date(
      Date.parse(requestedAt) - 30 * 60_000,
    ).toISOString();
    expect(prepared.modifiableUntil).toBe(deadline);
    expect(prepared.cancelableUntil).toBe(deadline);
    const sms = buildVoiceBookingResultSmsBody({
      bookingStatus: "succeeded",
      orderId: prepared.orderId,
      errorCode: null,
      order: prepared,
    });
    expect(sms).toContain("預約時間 ");
    expect(sms).not.toContain("即時叫車");
  });
});

describe("VCS-ORDERCORE-001: applyVoiceBookingQualification product/mode boundary", () => {
  it("rejects a cross-product handoff from reservation to realtime taxi", () => {
    expect(() =>
      applyVoiceBookingQualification(
        makeOrderForQualification({
          dispatchSemantics: "reservation",
          serviceProductCode: "taxi_reservation",
          timingMode: "scheduled",
        }),
        {
          bookingQualification: makeQualification({ timingMode: "on_demand" }),
          bookingRequirements: makeBookingRequirements(),
        },
      ),
    ).toThrow(ApiRequestError);
  });

  it("rejects dumping an ordinary taxi order into the multi-taxi runtime profile", () => {
    expect(() =>
      applyVoiceBookingQualification(
        makeOrderForQualification({ runtimeProfileCode: "multi_taxi_direct" }),
        {
          bookingQualification: makeQualification(),
          bookingRequirements: makeBookingRequirements(),
        },
      ),
    ).toThrow(ApiRequestError);
  });
});

describe("VCS-ORDERCORE-001: OwnedMobilityService.createVoiceOrder real persistence path", () => {
  it("creates a realtime order through the real repository CAS insert", async () => {
    const fakeDb = createFakeOwnedOrdersDb();
    const repository = new OwnedMobilityRepository(fakeDb.db as never);
    const service = createRealOwnedMobilityService(repository);
    const order = makeOrderForQualification({
      orderId: "ord_realtime_1",
      bookingQualification: makeQualification({ timingMode: "on_demand" }),
    });

    const created = await service.createVoiceOrder(order, "test_create_realtime");

    expect(created.aggregateVersion).toBe(1);
    expect(created.runtimeProfileCode).toBe("ordinary_taxi");
    expect(created.serviceProductCode).toBe("taxi_realtime");
    expect(fakeDb.getCommitted("ord_realtime_1")?.aggregateVersion).toBe(1);
  });

  it("creates a scheduled reservation order through the same real path", async () => {
    const fakeDb = createFakeOwnedOrdersDb();
    const repository = new OwnedMobilityRepository(fakeDb.db as never);
    const service = createRealOwnedMobilityService(repository);
    const order = makeOrderForQualification({
      orderId: "ord_reservation_1",
      dispatchSemantics: "reservation",
      bookingQualification: makeQualification({
        timingMode: "scheduled",
        serviceProductCode: "taxi_reservation",
        requestedAt: new Date(Date.now() + 3600_000).toISOString(),
      }),
    });

    const created = await service.createVoiceOrder(order, "test_create_scheduled");

    expect(created.serviceProductCode).toBe("taxi_reservation");
    expect(created.timingMode).toBe("scheduled");
  });

  it("rejects a second create for the same order_id as a duplicate voice link, not a silent overwrite", async () => {
    const fakeDb = createFakeOwnedOrdersDb();
    const repository = new OwnedMobilityRepository(fakeDb.db as never);
    const service = createRealOwnedMobilityService(repository);
    const order = makeOrderForQualification({ orderId: "ord_dup_1" });
    await service.createVoiceOrder(order, "test_create_first");

    await expect(
      service.createVoiceOrder(
        makeOrderForQualification({ orderId: "ord_dup_1" }),
        "test_create_duplicate",
      ),
    ).rejects.toMatchObject({ code: "VOICE_ORDER_DUPLICATE_LINK" });
  });

  it("fails closed without a durable repository instead of writing to memory only", async () => {
    const service = createRealOwnedMobilityService(undefined);
    await expect(
      service.createVoiceOrder(
        makeOrderForQualification({ orderId: "ord_no_db" }),
        "test_create_no_db",
      ),
    ).rejects.toMatchObject({ code: "OWNED_MOBILITY_DB_REQUIRED" });
  });
});

describe("VCS-ORDERCORE-001: OwnedMobilityService.commitVoiceOrderMutation version race", () => {
  it("applies a mutation and increments aggregateVersion through the real CAS update", async () => {
    const seed = makeOrderForQualification({ orderId: "ord_commit_1" });
    const fakeDb = createFakeOwnedOrdersDb([seed]);
    const repository = new OwnedMobilityRepository(fakeDb.db as never);
    const service = createRealOwnedMobilityService(repository);

    const result = await service.commitVoiceOrderMutation(
      "ord_commit_1",
      "test_commit",
      (current, currentVersion) => {
        expect(currentVersion).toBe(1);
        return {
          order: { ...current, notes: "updated by change tool" },
          result: "ok",
        };
      },
    );

    expect(result).toBe("ok");
    expect(fakeDb.getCommitted("ord_commit_1")?.aggregateVersion).toBe(2);
    expect(fakeDb.getCommitted("ord_commit_1")?.record.notes).toBe(
      "updated by change tool",
    );
  });

  it("rejects the commit as VOICE_ORDER_VERSION_CONFLICT when another writer committed first", async () => {
    const seed = makeOrderForQualification({ orderId: "ord_commit_2" });
    const fakeDb = createFakeOwnedOrdersDb([seed]);
    const repository = new OwnedMobilityRepository(fakeDb.db as never);
    const service = createRealOwnedMobilityService(repository);

    await expect(
      service.commitVoiceOrderMutation(
        "ord_commit_2",
        "test_commit_race",
        (current) => {
          // A concurrent writer commits a newer version while this
          // transaction still holds its own (now stale) read.
          fakeDb.bumpVersionDirectly("ord_commit_2");
          return { order: { ...current, notes: "lost the race" }, result: null };
        },
      ),
    ).rejects.toMatchObject({ code: "VOICE_ORDER_VERSION_CONFLICT" });

    // The loser's write must not have landed.
    expect(fakeDb.getCommitted("ord_commit_2")?.record.notes).not.toBe(
      "lost the race",
    );
  });

  it("surfaces a missing order as OWNED_ORDER_NOT_FOUND instead of fabricating one", async () => {
    const fakeDb = createFakeOwnedOrdersDb();
    const repository = new OwnedMobilityRepository(fakeDb.db as never);
    const service = createRealOwnedMobilityService(repository);

    await expect(
      service.commitVoiceOrderMutation("ord_missing", "test_commit_missing", (c) => ({
        order: c,
        result: null,
      })),
    ).rejects.toMatchObject({ code: "OWNED_ORDER_NOT_FOUND" });
  });
});

describe("VCS-ORDERCORE-001: cancelOwnedOrder reuse keeps existing tenant/passenger/multi-taxi guards, no bypass", () => {
  it.each([1, 7])(
    "cancels v%i once and projects the CAS result only after the voice transaction commits",
    async (version) => {
      const seed = makeOrderForQualification({ aggregateVersion: version });
      const fakeDb = createFakeOwnedOrdersDb([seed]);
      const repository = new OwnedMobilityRepository(fakeDb.db as never);
      const service = createRealOwnedMobilityService(repository);
      const cancellation = await repository.withTransaction(
        async (executor) => {
          const result = await service.cancelOwnedOrder(
            seed.orderId,
            {},
            undefined,
            {
              executor,
              verifyAggregatePrecondition: (locked) => {
                expect(locked.aggregateVersion).toBe(version);
              },
            },
          );
          expect(fakeDb.getCommitted(seed.orderId)?.record).toEqual(seed);
          expect(service.listOrders()).toHaveLength(0);
          return result;
        },
      );

      const expected = { status: "cancelled", aggregateVersion: version + 1 };
      expect(cancellation.order).toMatchObject(expected);
      expect(fakeDb.getCommitted(seed.orderId)).toMatchObject({
        aggregateVersion: version + 1,
        record: expected,
      });
      expect(service.listOrders()).toHaveLength(0);
      await cancellation.finalize();
      expect(service.getOrder(seed.orderId)).toMatchObject(expected);
      await expect(
        service.cancelOwnedOrder(seed.orderId, {}),
      ).rejects.toMatchObject({
        code: "ORDER_NOT_CANCELABLE",
      });
      expect(fakeDb.getCommitted(seed.orderId)?.aggregateVersion).toBe(
        version + 1,
      );
    },
  );

  it.each(["completed", "cancelled"] as const)(
    "rejects a same-version %s order locked after a cancelable preview without attempting writes",
    async (status) => {
      const { seed, dispatch, fakeDb, repository, service } =
        createAssignedCancellationFixture();
      const preview = await service.getOrderForRead(seed.orderId);
      expect(preview).toMatchObject({
        status: "assigned",
        aggregateVersion: 7,
      });

      // Only the order changed. The pending offer must remain available for reconciliation.
      fakeDb.setStatusDirectly(preview.orderId, status);
      const terminal = { ...seed, status };
      const before = service.getReportingSnapshot();
      const load = vi.spyOn(repository, "loadOrderCancellationForUpdate");
      const cas = vi.spyOn(repository, "updateOrderWithCas");
      const persist = vi.spyOn(repository, "persistOrderWorkflow");
      const release = vi.spyOn(
        repository,
        "releaseDispatchResourceReservations",
      );
      const checked: OwnedOrderRecord[] = [];

      await repository.withTransaction(async (executor) => {
        // Observe the locked row without rejecting it. Let the service guard
        // reject the cancellation and the outer transaction commit normally.
        await expect(
          service.cancelOwnedOrder(preview.orderId, {}, undefined, {
            executor,
            verifyAggregatePrecondition: (locked) => {
              checked.push(structuredClone(locked));
            },
          }),
        ).rejects.toMatchObject({
          status: 409,
          code: "ORDER_NOT_CANCELABLE",
          response: {
            error: { details: { orderId: preview.orderId, status } },
          },
        });
        expect(load).toHaveBeenCalledExactlyOnceWith(executor, preview.orderId);
        expect(load).toHaveResolvedWith(
          expect.objectContaining({ ...dispatch, order: terminal }),
        );
      });

      expect(checked).toMatchObject([terminal]);
      expect(cas).not.toHaveBeenCalled();
      expect(persist).not.toHaveBeenCalled();
      expect(release).not.toHaveBeenCalled();
      expect(fakeDb.writes).toEqual([]);
      expect(fakeDb.statements.at(-1)).toBe("COMMIT");
      expect(fakeDb.getCommitted(preview.orderId)).toEqual({
        aggregateVersion: preview.aggregateVersion,
        record: terminal,
      });
      expect(service.getReportingSnapshot()).toEqual(before);
    },
  );

  it("rolls cancellation back when confirmation fails after the savepoint", async () => {
    const seed = makeOrderForQualification();
    const fakeDb = createFakeOwnedOrdersDb([seed]);
    const repository = new OwnedMobilityRepository(fakeDb.db as never);
    const service = createRealOwnedMobilityService(repository);
    await expect(
      repository.withTransaction(async (executor) => {
        const result = await service.cancelOwnedOrder(
          seed.orderId,
          {},
          undefined,
          {
            executor,
          },
        );
        expect(result.order.aggregateVersion).toBe(2);
        throw new Error("receipt write failed");
      }),
    ).rejects.toThrow("receipt write failed");
    expect(fakeDb.getCommitted(seed.orderId)?.record).toEqual(seed);
    expect(service.listOrders()).toHaveLength(0);
  });

  it("rejects a stale cancellation write without publishing a projection", async () => {
    const { seed, fakeDb, repository, service } =
      createAssignedCancellationFixture();
    await expect(
      repository.withTransaction((executor) =>
        service.cancelOwnedOrder(seed.orderId, {}, undefined, {
          executor,
          verifyAggregatePrecondition: () =>
            fakeDb.bumpVersionDirectly(seed.orderId),
        }),
      ),
    ).rejects.toMatchObject({ code: "ORDER_VERSION_CHANGED" });
    expect(fakeDb.writes).toEqual([
      expect.stringMatching(/^UPDATE ops\.phase1_owned_orders SET/),
    ]);
    expect(fakeDb.getCommitted(seed.orderId)?.record).toEqual(seed);
    expect(service.listOrders()).toHaveLength(0);
  });

  it("cancels an existing voice ordinary-taxi order via the same real cancellation path, without systemBypassCancelableCheck", async () => {
    const service = createRealOwnedMobilityService(undefined);
    const order = makeOrderForQualification({
      orderId: "ord_cancel_1",
      status: "ready_for_dispatch",
    });
    (service as unknown as { orders: OwnedOrderRecord[] }).orders = [order];

    const cancelled = await service.cancelOwnedOrder("ord_cancel_1", {
      reason: "passenger requested",
    });

    expect((cancelled as OwnedOrderRecord).status).toBe("cancelled");
    expect((cancelled as OwnedOrderRecord).cancelReason).toBe(
      "passenger requested",
    );
  });

  it("still rejects cancelling an already-completed order (no implicit bypass of the cancelable check)", async () => {
    const service = createRealOwnedMobilityService(undefined);
    const order = makeOrderForQualification({
      orderId: "ord_cancel_2",
      status: "completed",
    });
    (service as unknown as { orders: OwnedOrderRecord[] }).orders = [order];

    await expect(
      service.cancelOwnedOrder("ord_cancel_2", { reason: "too late" }),
    ).rejects.toMatchObject({ code: "ORDER_NOT_CANCELABLE" });
  });

  it("rejects the account_passenger multi-taxi cancellation policy for a plain ordinary-taxi voice order", async () => {
    // Guards against shoving an ordinary taxi order through the multi-taxi
    // short-lead cancellation policy just because a caller asked nicely.
    const service = createRealOwnedMobilityService(undefined);
    const order = makeOrderForQualification({
      orderId: "ord_cancel_3",
      status: "ready_for_dispatch",
      runtimeProfileCode: "ordinary_taxi",
    });
    (service as unknown as { orders: OwnedOrderRecord[] }).orders = [order];

    await expect(
      service.cancelOwnedOrder(
        "ord_cancel_3",
        { reason: "account passenger cancel" },
        undefined,
        { cancellationPolicy: "account_passenger" },
      ),
    ).rejects.toMatchObject({ code: "ORDER_NOT_CANCELABLE" });
  });
});
