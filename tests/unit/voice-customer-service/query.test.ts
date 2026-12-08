import { describe, expect, it } from "vitest";
import type {
  OwnedOrderRecord,
  TrustedExecutionContext,
  VoiceIdentityGrant,
  VoiceOperationReceiptView,
} from "@drts/contracts";
import { ApiRequestError } from "../../../apps/api/src/common/api-envelope";
import type { OwnedMobilityService } from "../../../apps/api/src/modules/owned-mobility/owned-mobility.service";
import { VoiceBookingAuthorizationService } from "../../../apps/api/src/modules/voice-booking/voice-booking-authorization.service";
import {
  createVoiceBookingQueryToolPort,
  type VoiceQueryOrderReader,
} from "../../../apps/api/src/modules/voice-booking/voice-booking-query-tools";
import type {
  VoiceBookingRepository,
  VoiceCommandReceiptRecord,
  VoiceIntentRecord,
  VoiceSessionRecord,
} from "../../../apps/api/src/modules/voice-booking/voice-booking.repository";
import { VoiceDispatchProjectionService } from "../../../apps/api/src/modules/voice-booking/voice-dispatch-projection.service";
import type { VoiceVerifiedExecutionContext } from "../../../apps/api/src/modules/voice-booking/voice-customer-service-ports";

const SID = "vs-query-1";
const SCOPE_ID = "scope-taxi-1";
const CALL_ID = "call_query_1";

function makeCtx(
  executionRef: string,
  grant: VoiceIdentityGrant | null = null,
): VoiceVerifiedExecutionContext {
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
    grant,
    activeTaskRef: null,
  };
}

/** Mirrors `VoiceBookingAuthorizationService`'s own real query shape
 * (`auth.test.ts`'s `makeAuthRepositoryStub`) so QUERY is tested against the
 * authoritative VCS-AUTH-001 primitive, not a reinvented ownership check. */
function makeRepoStub(config: {
  boundOrders: ReadonlyArray<{ intentId: string; orderId: string }>;
  grantedOrderRefs?: readonly string[];
}): VoiceBookingRepository {
  const session: Partial<VoiceSessionRecord> = {
    voiceSessionId: SID,
    callId: CALL_ID,
    resourceScopeId: SCOPE_ID,
  };
  const intents: Partial<VoiceIntentRecord>[] = config.boundOrders.map((b) => ({
    intentId: b.intentId,
    action: "create_owned_order",
    boundOrderId: b.orderId,
  }));
  return {
    findSessionById: async (id: string) =>
      id === SID ? (session as VoiceSessionRecord) : null,
    findResourceScopeById: async () => ({
      resourceScopeId: SCOPE_ID,
      brandId: "brand-1",
    }),
    listSessionIntents: async () => intents as VoiceIntentRecord[],
    findReceiptByActionKey: async (
      _brandId: string,
      _callId: string,
      intentId: string,
    ) => {
      const match = config.boundOrders.find((b) => b.intentId === intentId);
      return match
        ? ({ status: "succeeded", orderId: match.orderId } as VoiceCommandReceiptRecord)
        : null;
    },
    listCallResourceLinks: async () => [],
    listActiveIdentityGrants: async () =>
      (config.grantedOrderRefs ?? []).length
        ? [
            {
              revokedAt: null,
              expiresAt: "2099-01-01T00:00:00.000Z",
              allowedResourceRefs: [...(config.grantedOrderRefs ?? [])],
            },
          ]
        : [],
  } as unknown as VoiceBookingRepository;
}

function makeOrder(overrides: Partial<OwnedOrderRecord>): OwnedOrderRecord {
  return {
    orderId: "unset",
    orderNo: "VOICE-ORD",
    orderDomain: "owned",
    orderSource: "phone",
    serviceBucket: "standard_taxi",
    dispatchSemantics: "realtime",
    businessDispatchSubtype: null,
    runtimeProfileCode: "ordinary_taxi",
    serviceProductCode: "taxi_realtime",
    timingMode: "on_demand",
    tenantId: null,
    partnerId: null,
    partnerProgramId: null,
    partnerEntrySlug: null,
    eligibilityVerificationId: null,
    issuerAuthorizationRef: null,
    passengerDisclosure: null,
    status: "created",
    aggregateVersion: 1,
    pickup: {
      address: "台北車站東三門",
      normalizedAddress: "台北車站東三門",
      maskedAddress: "台北車站附近",
      lat: 25.0478,
      lng: 121.5191,
    },
    dropoff: {
      address: "台北市信義區市府路1號",
      normalizedAddress: "台北市信義區市府路1號",
      maskedAddress: "信義區市府路附近",
      lat: 25.0375,
      lng: 121.5637,
    },
    passenger: { name: "Voice Caller", phone: "0912345678" },
    bookingId: null,
    bookingType: null,
    etaSnapshot: null,
    callId: CALL_ID,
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
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-01T00:00:00.000Z",
    ...overrides,
  } as OwnedOrderRecord;
}

function makeOwnedMobilityStub(
  orders: ReadonlyMap<string, OwnedOrderRecord>,
): OwnedMobilityService {
  return {
    requireOrder: (orderId: string) => {
      const order = orders.get(orderId);
      if (!order) throw new Error("order not found");
      return order;
    },
    getActiveDispatchJobForOrder: () => null,
    getLatestDispatchJobForOrder: () => null,
    getActiveDispatchAssignmentForOrder: () => null,
    getActiveDriverTaskForAssignment: () => null,
  } as unknown as OwnedMobilityService;
}

function makeOrderReader(
  orders: ReadonlyMap<string, OwnedOrderRecord>,
): VoiceQueryOrderReader {
  return {
    async getOrderForRead(orderId: string) {
      const order = orders.get(orderId);
      if (!order) {
        throw new ApiRequestError(404, "ORDER_NOT_FOUND", "Order not found.");
      }
      return order;
    },
  };
}

describe("VCS-QUERY-001: list_bookings, get_booking, get_operation_status public projections", () => {
  it("VA-B06/L06/L08/S01: lists only authorized bookings, ranks multi-candidate recency, and resolves get_booking per distinct ref without crossing wires", async () => {
    const orderA = makeOrder({
      orderId: "ORD-A",
      status: "completed",
      createdAt: "2026-11-01T00:00:00.000Z",
      cancelledAt: null,
    });
    const orderB = makeOrder({
      orderId: "ORD-B",
      status: "created",
      createdAt: "2026-12-05T00:00:00.000Z",
    });
    const orderC = makeOrder({
      orderId: "ORD-C",
      status: "created",
      createdAt: "2026-12-07T00:00:00.000Z",
    });
    const orders = new Map([
      ["ORD-A", orderA],
      ["ORD-B", orderB],
      ["ORD-C", orderC],
    ]);

    const repo = makeRepoStub({
      boundOrders: [{ intentId: "int-a", orderId: "ORD-A" }],
      grantedOrderRefs: ["ORD-B"],
    });
    const authorization = new VoiceBookingAuthorizationService(repo);
    const dispatchProjection = new VoiceDispatchProjectionService(
      makeOwnedMobilityStub(orders),
      undefined,
    );
    const port = createVoiceBookingQueryToolPort({
      authorization,
      orders: makeOrderReader(orders),
      dispatch: dispatchProjection,
      now: () => Date.parse("2026-12-08T05:30:00.000Z"),
    });

    // list_bookings only ever surfaces session-bound + DB-persisted-grant
    // bookings (ORD-A, ORD-B) -- never the merely-passed-in ctx.grant (ORD-C),
    // and never mutates any order while reading.
    const list = await port.listBookings({}, makeCtx("exec-list-1"));
    expect(list.outcome).toBe("ok");
    const bookings = list.data.bookings as Array<Record<string, unknown>>;
    expect(bookings.map((b) => b.booking_ref)).toEqual(["ORD-B", "ORD-A"]);
    expect(bookings[0]).toMatchObject({
      booking_ref: "ORD-B",
      recency_rank: 1,
      relative_label: "最近一筆",
      status: "created",
      dispatch_announcement: "已受理，正在找車",
    });
    expect(bookings[1]).toMatchObject({
      booking_ref: "ORD-A",
      recency_rank: 2,
      relative_label: "上一筆",
      status: "completed",
      dispatch_announcement: "行程已完成",
    });
    // Minimal public fields: masked address preferred over raw address.
    expect(bookings[0]?.pickup_address).toBe("台北車站附近");

    // get_booking resolves each distinct ref to its own data (兩單指代).
    const getA = await port.getBooking(
      { booking_ref: "ORD-A" },
      makeCtx("exec-get-a"),
    );
    expect(getA.outcome).toBe("ok");
    expect(getA.data).toMatchObject({ booking_ref: "ORD-A", status: "completed" });

    const getB = await port.getBooking(
      { booking_ref: "ORD-B" },
      makeCtx("exec-get-b"),
    );
    expect(getB.outcome).toBe("ok");
    expect(getB.data).toMatchObject({ booking_ref: "ORD-B", status: "created" });

    // ORD-C is outside the session/DB-grant scope but inside this turn's
    // explicit identity grant (跨通合法範圍): get_booking must still resolve
    // it via the grant path, without list_bookings ever having exposed it.
    const grantForC: VoiceIdentityGrant = {
      grantRef: "grant_c",
      voiceSessionId: SID,
      principalId: "pax-c",
      actorKind: "passenger",
      allowedScopes: ["booking_access"],
      boundBookingRefs: ["ORD-C"],
      verifiedMethod: "sms_otp",
      issuedAt: "2026-12-08T00:00:00.000Z",
      expiresAt: "2026-12-08T06:00:00.000Z",
      revokedAt: null,
    };
    const getC = await port.getBooking(
      { booking_ref: "ORD-C" },
      makeCtx("exec-get-c", grantForC),
    );
    expect(getC.outcome).toBe("ok");
    expect(getC.data).toMatchObject({ booking_ref: "ORD-C", status: "created" });

    // Reject privilege escalation: an order outside every authorized source.
    const getUnowned = await port.getBooking(
      { booking_ref: "ORD-OTHER-PASSENGER" },
      makeCtx("exec-get-x"),
    );
    expect(getUnowned.outcome).toBe("rejected");
    expect(getUnowned.error_code).toBe("RESOURCE_NOT_ACCESSIBLE");

    // An expired identity grant must fail closed even for its own bound ref.
    const expiredGrant: VoiceIdentityGrant = {
      ...grantForC,
      expiresAt: "2020-01-01T00:00:00.000Z",
    };
    const getExpired = await port.getBooking(
      { booking_ref: "ORD-C" },
      makeCtx("exec-get-expired", expiredGrant),
    );
    expect(getExpired.outcome).toBe("rejected");
    expect(getExpired.error_code).toBe("GRANT_EXPIRED");

    // Read-only guarantee: none of the above touched the order map contents.
    expect(orders.get("ORD-A")?.status).toBe("completed");
    expect(orders.get("ORD-B")?.status).toBe("created");
  });

  it("VA-S01: reports IDENTITY_REQUIRED when the call has no bound or granted bookings yet", async () => {
    const repo = makeRepoStub({ boundOrders: [] });
    const authorization = new VoiceBookingAuthorizationService(repo);
    const port = createVoiceBookingQueryToolPort({ authorization });

    const list = await port.listBookings({}, makeCtx("exec-empty"));
    expect(list.outcome).toBe("needs_identity");
    expect(list.error_code).toBe("IDENTITY_REQUIRED");
    expect(list.data.bookings).toEqual([]);
  });

  it("VA-R04/R08: get_booking marks a read failure as unknown rather than fabricating a status, and list_bookings keeps it instead of silently dropping it", async () => {
    const repo = makeRepoStub({
      boundOrders: [{ intentId: "int-missing", orderId: "ORD-MISSING" }],
    });
    const authorization = new VoiceBookingAuthorizationService(repo);
    // The order aggregate reader (ORDERCORE's external boundary) has no
    // record for this orderId even though AUTH-001 authorizes it -- a data
    // integrity gap must surface as "unknown", never a fabricated "active".
    const port = createVoiceBookingQueryToolPort({
      authorization,
      orders: makeOrderReader(new Map()),
    });

    const detail = await port.getBooking(
      { booking_ref: "ORD-MISSING" },
      makeCtx("exec-missing"),
    );
    expect(detail.outcome).toBe("ok");
    expect(detail.data).toMatchObject({ data_state: "unknown", status: "unknown" });

    const list = await port.listBookings({}, makeCtx("exec-missing-list"));
    const bookings = list.data.bookings as Array<Record<string, unknown>>;
    expect(bookings).toHaveLength(1);
    expect(bookings[0]).toMatchObject({
      booking_ref: "ORD-MISSING",
      data_state: "unknown",
      status: "unknown",
    });
  });

  it("filters list_bookings by recognized status hint and by from/to window, never excluding on an unrecognized hint", async () => {
    const orders = new Map([
      [
        "ORD-DONE",
        makeOrder({
          orderId: "ORD-DONE",
          status: "completed",
          createdAt: "2026-11-01T00:00:00.000Z",
        }),
      ],
      [
        "ORD-LIVE",
        makeOrder({
          orderId: "ORD-LIVE",
          status: "created",
          createdAt: "2026-12-05T00:00:00.000Z",
        }),
      ],
    ]);
    const repo = makeRepoStub({
      boundOrders: [
        { intentId: "int-done", orderId: "ORD-DONE" },
        { intentId: "int-live", orderId: "ORD-LIVE" },
      ],
    });
    const authorization = new VoiceBookingAuthorizationService(repo);
    const port = createVoiceBookingQueryToolPort({
      authorization,
      orders: makeOrderReader(orders),
    });

    const completedOnly = await port.listBookings(
      { status: "已完成" },
      makeCtx("exec-filter-done"),
    );
    expect(
      (completedOnly.data.bookings as Array<Record<string, unknown>>).map(
        (b) => b.booking_ref,
      ),
    ).toEqual(["ORD-DONE"]);

    const unrecognizedHint = await port.listBookings(
      { status: "某種奇怪的狀態" },
      makeCtx("exec-filter-unknown-hint"),
    );
    expect(
      (unrecognizedHint.data.bookings as Array<Record<string, unknown>>).length,
    ).toBe(2);

    const windowed = await port.listBookings(
      { from: "2026-12-01T00:00:00Z" },
      makeCtx("exec-filter-window"),
    );
    expect(
      (windowed.data.bookings as Array<Record<string, unknown>>).map(
        (b) => b.booking_ref,
      ),
    ).toEqual(["ORD-LIVE"]);
  });

  it("VA-R02/R04/R07/R08: get_operation_status projects the authoritative receipt truthfully, including a late-arriving transition from pending to succeeded", async () => {
    let receipt: VoiceOperationReceiptView | null = {
      operationRef: "op_1",
      taskRef: "task_1",
      actionKey: "brand-1:call-1:intent-1:create_owned_order",
      effect: "create_booking",
      state: "pending",
      receiptVersion: 1,
      resourceType: null,
      resourceRef: null,
      pendingReason: "awaiting_dispatch_acceptance",
      updatedAt: "2026-12-08T05:00:00.000Z",
    };

    const authorization = new VoiceBookingAuthorizationService(makeRepoStub({ boundOrders: [] }));
    const port = createVoiceBookingQueryToolPort({
      authorization,
      operations: {
        async findOperationByExecutionRef() {
          return receipt;
        },
      },
    });

    const pendingResult = await port.getOperationStatus(
      { operation_ref: "op_1" },
      makeCtx("exec-op-1"),
    );
    expect(pendingResult.outcome).toBe("ok");
    expect(pendingResult.data).toMatchObject({
      status: "pending",
      pending_reason: "awaiting_dispatch_acceptance",
      resource_ref: null,
    });

    // The result arrives late (晚到結果規則): a second poll must reflect the
    // fresh authoritative state, never the previously reported "pending".
    receipt = {
      ...receipt,
      state: "succeeded",
      resourceType: "order",
      resourceRef: "ORD-NEW-1",
      pendingReason: null,
      receiptVersion: 2,
      updatedAt: "2026-12-08T05:05:00.000Z",
    };
    const succeededResult = await port.getOperationStatus(
      { operation_ref: "op_1" },
      makeCtx("exec-op-2"),
    );
    expect(succeededResult.outcome).toBe("ok");
    expect(succeededResult.data).toMatchObject({
      status: "succeeded",
      resource_ref: "ORD-NEW-1",
      receipt_version: 2,
    });

    // A reader with nothing for this ref must reject, never fabricate a status.
    const emptyPort = createVoiceBookingQueryToolPort({
      authorization,
      operations: {
        async findOperationByExecutionRef() {
          return null;
        },
      },
    });
    const rejectedResult = await emptyPort.getOperationStatus(
      { operation_ref: "op_never_existed" },
      makeCtx("exec-op-missing"),
    );
    expect(rejectedResult.outcome).toBe("rejected");
    expect(rejectedResult.error_code).toBe("RESOURCE_NOT_ACCESSIBLE");
  });
});
