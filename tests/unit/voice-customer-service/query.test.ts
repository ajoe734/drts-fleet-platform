import { beforeEach, describe, expect, it, vi } from "vitest";
import type {
  BookingQualification,
  OwnedOrderRecord,
  TrustedExecutionContext,
  VoiceCapabilityTokenClaims,
  VoiceOperationReceiptView,
} from "@drts/contracts";
import type { DatabaseService } from "../../../apps/api/src/common/db";
import { OwnedMobilityService } from "../../../apps/api/src/modules/owned-mobility/owned-mobility.service";
import { VoiceBookingAuthorizationService } from "../../../apps/api/src/modules/voice-booking/voice-booking-authorization.service";
import {
  VoiceBookingRepository,
  type VoiceCommandReceiptRecord,
  type VoiceIntentRecord,
  type VoiceSessionRecord,
} from "../../../apps/api/src/modules/voice-booking/voice-booking.repository";
import { VoiceDispatchProjectionService } from "../../../apps/api/src/modules/voice-booking/voice-dispatch-projection.service";
import { VoiceDomainToolPorts } from "../../../apps/api/src/modules/voice-booking/voice-domain-tool-ports";
import { VoiceHandoffToolPorts } from "../../../apps/api/src/modules/voice-booking/voice-handoff-tool-ports";
import { VoiceToolGatewayService } from "../../../apps/api/src/modules/voice-booking/voice-tool-gateway.service";

const SID = "vs-query-1";
const SCOPE_ID = "scope-taxi-1";
const CALL_ID = "call_query_1";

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
    scopes: ["order_read_bound", "session_execute"],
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
    sourceUtteranceRefs: [],
    inputEpoch: 1,
    lastProcessedInputSequence: 1,
  };
}

function makeRepoStub(config: {
  boundOrders: ReadonlyArray<{ intentId: string; orderId: string }>;
  grantedOrderRefs?: readonly string[];
  expiredGrantOrderRefs?: readonly string[];
  intentsByOperationRef?: ReadonlyMap<string, VoiceIntentRecord>;
  getOperationReceipt?: (
    sid: string,
    opRef: string,
  ) => Promise<VoiceOperationReceiptView | null>;
}): VoiceBookingRepository {
  const session: Partial<VoiceSessionRecord> = {
    voiceSessionId: SID,
    callId: CALL_ID,
    resourceScopeId: SCOPE_ID,
    routeProfileVersion: 1,
    leaseEpoch: 1,
    controlOwner: "ai",
    lineBindingId: "line-1",
  };
  const intents: Partial<VoiceIntentRecord>[] = config.boundOrders.map((b) => ({
    intentId: b.intentId,
    action: "create_owned_order",
    boundOrderId: b.orderId,
  }));
  const grants = [
    ...((config.grantedOrderRefs ?? []).length
      ? [
          {
            revokedAt: null,
            expiresAt: "2099-01-01T00:00:00.000Z",
            allowedResourceRefs: [...(config.grantedOrderRefs ?? [])],
          },
        ]
      : []),
    ...((config.expiredGrantOrderRefs ?? []).length
      ? [
          {
            revokedAt: null,
            expiresAt: "2020-01-01T00:00:00.000Z",
            allowedResourceRefs: [...(config.expiredGrantOrderRefs ?? [])],
          },
        ]
      : []),
  ];
  return {
    findSessionById: async (id: string) =>
      id === SID ? (session as VoiceSessionRecord) : null,
    findResourceScopeById: async () => ({
      resourceScopeId: SCOPE_ID,
      brandId: "brand-1",
      status: "active",
      runtimeMapping: {},
    }),
    listSessionIntents: async () => intents as VoiceIntentRecord[],
    findIntentByOperationRef: async (_sid: string, opRef: string) =>
      config.intentsByOperationRef?.get(opRef) ?? null,
    findOperationReceiptByExecutionRef: async (sid: string, opRef: string) =>
      config.getOperationReceipt
        ? config.getOperationReceipt(sid, opRef)
        : null,
    findReceiptByActionKey: async (
      _brandId: string,
      _callId: string,
      intentId: string,
    ) => {
      const match = config.boundOrders.find((b) => b.intentId === intentId);
      return match
        ? ({
            status: "succeeded",
            orderId: match.orderId,
          } as VoiceCommandReceiptRecord)
        : null;
    },
    listCallResourceLinks: async () => [],
    listActiveIdentityGrants: async () =>
      grants.filter(
        (g) => !g.revokedAt && Date.parse(g.expiresAt) > Date.now(),
      ),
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
  const service = new OwnedMobilityService(
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    undefined,
    {
      isEnabled: () => true,
      findOrderById: async (id: string) => orders.get(id) ?? null,
    } as never,
  );
  // The in-memory dispatch projection reads synchronously from the same store.
  vi.spyOn(service, "requireOrder").mockImplementation((id) => {
    const order = orders.get(id);
    if (!order) throw new Error("order not found");
    return order;
  });
  return service;
}

function makePorts(
  repo: VoiceBookingRepository,
  orders: ReadonlyMap<string, OwnedOrderRecord> = new Map(),
) {
  const authorization = new VoiceBookingAuthorizationService(repo);
  const ownedMobility = makeOwnedMobilityStub(orders);
  const dispatchProjection = new VoiceDispatchProjectionService(
    ownedMobility,
    undefined,
  );
  const ports = new VoiceDomainToolPorts(
    new VoiceHandoffToolPorts(repo, {} as never),
    undefined,
    dispatchProjection,
    {
      sessions: {} as never,
      repository: repo,
      contacts: {} as never,
      drafts: {} as never,
      confirmation: {} as never,
      credential: "cred",
    },
    undefined,
    undefined,
    { ownedMobility },
  );
  return {
    ports,
    authorization,
    async run(
      name: Parameters<VoiceDomainToolPorts["executeToolCall"]>[0]["name"],
      args: Record<string, unknown>,
      execRef: string,
    ) {
      const gateway = new VoiceToolGatewayService(
        { authenticate: async () => makeClaims() } as never,
        repo,
        authorization,
        ports,
        {
          headers: {},
          deadline: Date.now() + 10_000,
          signal: new AbortController().signal,
        },
      );
      return gateway.executeToolCall({
        toolCall: { name, args },
        trustedContext: makeTrusted(execRef),
      });
    },
  };
}

describe("VCS-QUERY-001: VoiceDomainToolPorts list_bookings, get_booking, get_operation_status", () => {
  it("VA-B06/L06/L08/S01: lists only authorized bookings, resolves get_booking per distinct ref without crossing wires, and blocks expired/unowned orders", async () => {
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
      expiredGrantOrderRefs: ["ORD-C"],
    });
    const { run } = makePorts(repo, orders);

    // list_bookings only surfaces session-bound (ORD-A) + active DB-grant (ORD-B), never expired ORD-C.
    const list = await run("list_bookings", {}, "exec-list-1");
    expect(list.outcome).toBe("ok");
    const bookings = list.data.bookings as Array<Record<string, unknown>>;
    expect(bookings.map((b) => b.booking_ref).sort()).toEqual([
      "ORD-A",
      "ORD-B",
    ]);
    expect(bookings.find((b) => b.booking_ref === "ORD-B")).toMatchObject({
      booking_ref: "ORD-B",
      status: "created",
      dispatch_announcement: "已受理，正在找車",
    });
    expect(bookings.find((b) => b.booking_ref === "ORD-A")).toMatchObject({
      booking_ref: "ORD-A",
      status: "completed",
      dispatch_announcement: "行程已完成",
    });

    // get_booking resolves each distinct ref to its own data (兩單指代).
    const getA = await run(
      "get_booking",
      { booking_ref: "ORD-A" },
      "exec-get-a",
    );
    expect(getA.outcome).toBe("ok");
    expect(getA.data).toMatchObject({
      booking_ref: "ORD-A",
      status: "completed",
      dispatch_announcement: "行程已完成",
    });

    const getB = await run(
      "get_booking",
      { booking_ref: "ORD-B" },
      "exec-get-b",
    );
    expect(getB.outcome).toBe("ok");
    expect(getB.data).toMatchObject({
      booking_ref: "ORD-B",
      status: "created",
      dispatch_announcement: "已受理，正在找車",
    });

    // Reject privilege escalation: unowned order and expired-grant order fail closed.
    const getUnowned = await run(
      "get_booking",
      { booking_ref: "ORD-OTHER-PASSENGER" },
      "exec-get-x",
    );
    expect(getUnowned.outcome).toBe("rejected");
    expect(getUnowned.error_code).toBe("RESOURCE_NOT_ACCESSIBLE");

    const getExpired = await run(
      "get_booking",
      { booking_ref: "ORD-C" },
      "exec-get-expired",
    );
    expect(getExpired.outcome).toBe("rejected");
    expect(getExpired.error_code).toBe("RESOURCE_NOT_ACCESSIBLE");

    // Read-only guarantee: none of the above touched the order map contents.
    expect(orders.get("ORD-A")?.status).toBe("completed");
    expect(orders.get("ORD-B")?.status).toBe("created");
  });

  describe("C09 list_bookings through the gateway", () => {
    function fixture() {
      const orders = new Map([
        [
          "before",
          makeOrder({
            orderId: "before",
            createdAt: "2026-12-31T15:59:59.999Z",
            status: "completed",
          }),
        ],
        [
          "b",
          makeOrder({
            orderId: "b",
            createdAt: "2027-01-01T00:00+0800",
            status: "cancelled",
          }),
        ],
        ["a", makeOrder({ orderId: "a", createdAt: "2026-12-31T16:00Z" })],
        [
          "late",
          makeOrder({
            orderId: "late",
            createdAt: "2027-01-01T15:59:59.999Z",
            pickup: { ...makeOrder({}).pickup, address: "松山機場" },
          }),
        ],
        [
          "after",
          makeOrder({ orderId: "after", createdAt: "2027-01-01T16:00Z" }),
        ],
        [
          "expired",
          makeOrder({
            orderId: "expired",
            createdAt: "2026-12-31T16:00Z",
            status: "cancelled",
          }),
        ],
      ]);
      const read = vi.spyOn(orders, "get");
      const repo = makeRepoStub({
        boundOrders: [{ intentId: "intent", orderId: "before" }],
        grantedOrderRefs: ["b", "late", "missing", "after", "a"],
        expiredGrantOrderRefs: ["expired"],
      });
      const { run } = makePorts(repo, orders);
      return {
        read,
        list: (args: Record<string, unknown>) =>
          run("list_bookings", args, "exec-filter"),
      };
    }

    function airportTrips(
      first = "2026-12-31T16:00:00.000Z",
      second = "2026-12-31T17:00:00.000Z",
    ) {
      const trip = (orderId: string, requestedAt: string) =>
        makeOrder({
          orderId,
          status: "cancelled",
          pickup: { ...makeOrder({}).pickup, address: "松山機場" },
          bookingQualification: { requestedAt } as BookingQualification,
        });
      const orders = new Map([
        ["A", trip("A", first)],
        ["B", trip("B", second)],
      ]);
      const { run } = makePorts(
        makeRepoStub({ boundOrders: [], grantedOrderRefs: ["A", "B"] }),
        orders,
      );
      return {
        orders,
        get: (booking_ref: string) =>
          run("get_booking", { booking_ref }, "exec-get-airport"),
        list: (args: Record<string, unknown>) =>
          run("list_bookings", args, "exec-airport"),
      };
    }

    describe("Taipei pickup hints for authorized reservations", () => {
      beforeEach(() => {
        const clock = vi
          .spyOn(Date, "now")
          .mockReturnValue(Date.parse("2027-01-01T02:20:00Z"));
        return () => clock.mockRestore();
      });

      function reservation(orderId: string, requestedAt: string) {
        return makeOrder({
          orderId,
          dispatchSemantics: "reservation",
          timingMode: "scheduled",
          serviceProductCode: "taxi_reservation",
          reservationWindowStart: requestedAt,
        });
      }

      function reservations(...trips: OwnedOrderRecord[]) {
        const orders = new Map(trips.map((trip) => [trip.orderId, trip]));
        const { run } = makePorts(
          makeRepoStub({
            boundOrders: [],
            grantedOrderRefs: [...orders.keys()],
          }),
          orders,
        );
        return {
          orders,
          list: (args: Record<string, unknown>) =>
            run("list_bookings", args, "exec-reservations"),
        };
      }

      const nine = reservation("morning", "2027-01-02T01:00:00.000Z");
      const clarify = {
        outcome: "needs_input",
        data: { bookings: [] },
        suggested_next_actions: ["list_bookings"],
      };
      const unique = (booking_ref: string) => ({
        outcome: "ok",
        data: { bookings: [{ booking_ref }] },
      });

      function tomorrowAt(time: string) {
        return reservation(`trip-${time}`, `2027-01-02T${time}+08:00`);
      }

      it.each([
        ["明天早上那張預約單", "05:30", "09:00"],
        ["明天中午", "11:30", "12:30"],
        ["明天中午", "12:00", "13:00"],
        ["明天下午", "15:00", "18:00"],
        ["明天晚上", "17:30", "20:00"],
      ])(
        "clarifies %s without revealing either %s or %s",
        async (hint, first, second) => {
          const { list } = reservations(tomorrowAt(first), tomorrowAt(second));
          const result = await list({ hint });
          expect(result).toMatchObject(clarify);
          expect(result).toEqual(await list({ hint: "不存在" }));
        },
      );

      it.each([
        ["明天早上五點半", "05:30"],
        ["明天早上5:30", "05:30"],
        ["明天下午六點", "18:00"],
        ["明天下午六點半", "18:30"],
        ["明天晚上五點半", "17:30"],
        ["明天中午十一點半", "11:30"],
        ["明天中午一點", "13:00"],
      ])("matches %s at the overlapping hour %s", async (hint, time) => {
        const trip = tomorrowAt(time);
        const { list } = reservations(trip);
        expect(await list({ hint })).toMatchObject(unique(trip.orderId));
      });

      it.each([
        ["明天早上十點", "09:00"],
        ["明天9:00", "21:00"],
      ])("rejects %s when the only pickup is %s", async (hint, time) => {
        const { list } = reservations(tomorrowAt(time));
        expect(await list({ hint })).toMatchObject(clarify);
      });

      it.each([
        "明天早上九點那張預約單",
        "明天早上9點",
        "明天預約單",
        "明天早上九點",
        "明天那張預約單",
        "明天九點",
        "明天早上",
      ])("finds the single 09:00 reservation for %s", async (hint) => {
        const { list } = reservations(nine);
        expect(await list({ hint })).toMatchObject({
          outcome: "ok",
          data: {
            bookings: [
              {
                booking_ref: nine.orderId,
                timing_mode: "scheduled",
                requested_at: nine.reservationWindowStart,
              },
            ],
          },
        });
      });

      it.each([
        ["明天上午九點那一筆預約單", "morning"],
        ["明天早上９：００", "morning"],
        ["明天上午九點零五分的預約單", "five"],
        ["明天 09:05", "five"],
        ["明天九點半的那一趟", "half"],
        ["明天9點30分", "half"],
        ["明天中午十二點", "noon"],
        ["明天下午那一趟", "afternoon"],
        ["明天下午兩點十五分", "afternoon"],
        ["明天下午2:15那張", "afternoon"],
        ["明天十四點十五分", "afternoon"],
        ["明天晚上九點", "evening"],
        ["明天21:00", "evening"],
      ])("intersects the full clock and period in %s", async (hint, ref) => {
        const { list } = reservations(
          nine,
          reservation("five", "2027-01-02T09:05+08:00"),
          reservation("half", "2027-01-01T20:30-05:00"),
          reservation("noon", "2027-01-02T04:00Z"),
          reservation("afternoon", "2027-01-02T06:15Z"),
          reservation("evening", "2027-01-02T13:00Z"),
        );
        expect(await list({ hint })).toMatchObject(unique(ref));
      });

      it.each([
        "明天下午那一趟",
        "明天下午9點",
        "明天早上九點半",
        "明天上午九點一分",
        "明天09:01",
        "明天早上二九點",
        "明天九點六十分",
        "明天24:00",
        "明天9:0",
        "明天早上九點或十點",
        "明天早上九點那兩張預約單",
        "明天早上九點到松山機場的預約單",
        "明天早上九點那張預約單從台北車站",
        "後天早上九點",
      ])(
        "does not discard a conflicting or unknown clue in %s",
        async (hint) => {
          const { list } = reservations(nine);
          const result = await list({ hint });
          expect(result).toMatchObject(clarify);
          expect(result.data).toEqual({ bookings: [] });
          expect(result.error_message).toMatch(
            /from.*to.*list_bookings\(\{\}\).*confirm/i,
          );
          expect(JSON.stringify(result)).not.toContain(nine.orderId);
        },
      );

      it("keeps both possible hours and only returns the intersection, without changing orders", async () => {
        const { orders, list } = reservations(
          nine,
          {
            ...reservation("evening", "2027-01-02T21:00+08:00"),
            status: "cancelled",
          },
          reservation("later", "2027-01-02T09:01+08:00"),
        );
        const before = structuredClone(orders);
        const hint = "明天九點那筆預約單";
        const ambiguous = await list({ hint });
        expect(ambiguous).toMatchObject(clarify);
        expect(ambiguous).toEqual(await list({ hint: "明天早上" }));
        expect(ambiguous).toEqual(await list({ hint: "不存在" }));
        expect(await list({ hint, status: "已取消" })).toMatchObject(
          unique("evening"),
        );
        const range = {
          from: "2027-01-02T09:00+08:00",
          to: "2027-01-02T01:01Z",
        };
        expect(await list({ hint, ...range })).toMatchObject(unique("morning"));
        expect(
          await list({ hint, ...range, status: "cancelled" }),
        ).toMatchObject(clarify);
        expect(await list({ hint, to: range.from })).toMatchObject(clarify);
        expect(await list({ hint: "信義區", ...range })).toMatchObject(
          unique("morning"),
        );
        expect(await list({ hint: "evening", ...range })).toMatchObject(
          clarify,
        );
        expect((await list({})).data.bookings).toHaveLength(3);
        expect(orders).toEqual(before);
      });

      it("treats equivalent offsets as a tie and never infers uniqueness from a partial read", async () => {
        const { orders, list } = reservations(
          nine,
          reservation("same", "2027-01-02T09:00+0800"),
        );
        const args = { hint: "明天早上九點那張預約單" };
        expect(await list(args)).toMatchObject(clarify);
        const get = orders.get.bind(orders);
        vi.spyOn(orders, "get").mockImplementation((id) => {
          if (id === "same") throw new Error("read timed out");
          return get(id);
        });
        const result = await list(args);
        expect(result).toMatchObject({
          outcome: "unavailable",
          retryable: true,
          data: { bookings: [] },
        });
        expect(JSON.stringify(result)).not.toContain(nine.orderId);
      });

      it("rolls over the Taipei day and year at midnight, independent of UTC", async () => {
        const { list } = reservations(
          reservation("last", "2026-12-31T15:59:59.999Z"),
          reservation("first", "2026-12-31T16:00Z"),
          reservation("next", "2027-01-01T16:00Z"),
        );
        vi.mocked(Date.now).mockReturnValue(Date.parse("2026-12-31T15:59:59Z"));
        expect(await list({ hint: "今天晚上十一點五十九分" })).toMatchObject(
          unique("last"),
        );
        expect(await list({ hint: "明天凌晨零點" })).toMatchObject(
          unique("first"),
        );
        expect(await list({ hint: "後天00:00" })).toMatchObject(unique("next"));
        vi.mocked(Date.now).mockReturnValue(Date.parse("2026-12-31T16:00Z"));
        expect(await list({ hint: "昨天23:59" })).toMatchObject(unique("last"));
        expect(await list({ hint: "今天凌晨0點" })).toMatchObject(
          unique("first"),
        );
        expect(await list({ hint: "明天凌晨零點" })).toMatchObject(
          unique("next"),
        );
      });

      it("does not treat an immediate pickup as a reservation", async () => {
        const { list } = reservations(
          makeOrder({ orderId: "now", createdAt: "2027-01-01T01:00Z" }),
        );
        expect(await list({ hint: "今天早上九點那一趟" })).toMatchObject(
          unique("now"),
        );
        expect(await list({ hint: "今天早上九點那張預約單" })).toMatchObject(
          clarify,
        );
      });

      it("stops reading at grant expiry even if the repository still returns the grant", async () => {
        const orders = new Map([[nine.orderId, nine]]);
        const read = vi.spyOn(orders, "get");
        const repo = makeRepoStub({
          boundOrders: [],
          grantedOrderRefs: [nine.orderId],
        });
        const grants = await repo.listActiveIdentityGrants(
          SID,
          "booking_access",
        );
        const expiry = Date.now() + 1_000;
        vi.spyOn(repo, "listActiveIdentityGrants").mockResolvedValue(
          grants.map((grant) => ({
            ...grant,
            purpose: "booking_access",
            expiresAt: new Date(expiry).toISOString(),
          })),
        );
        const { run } = makePorts(repo, orders);
        const args = { hint: "明天早上九點" };
        expect(await run("list_bookings", args, "active")).toMatchObject(
          unique("morning"),
        );
        read.mockClear();
        vi.mocked(Date.now).mockReturnValue(expiry);
        expect(await run("list_bookings", args, "expired")).toMatchObject({
          outcome: "needs_identity",
          error_code: "IDENTITY_REQUIRED",
          data: { bookings: [] },
        });
        expect(read).not.toHaveBeenCalled();
      });

      it("checks grant ownership before matching identical pickup times across scopes", async () => {
        const trips = [nine, reservation("foreign", "2027-01-02T01:00Z")];
        const orders = new Map(trips.map((trip) => [trip.orderId, trip]));
        const read = vi.spyOn(orders, "get");
        // Supply DB rows for the real grant, session scope and ownership checks.
        const query = vi
          .fn()
          .mockResolvedValueOnce({
            rows: [
              {
                grant_id: "grant",
                voice_session_id: SID,
                purpose: "booking_access",
                allowed_resource_refs: [...orders.keys()],
                created_at: new Date(Date.now() - 1000),
                expires_at: new Date(Date.now() + 60_000),
              },
            ],
          })
          .mockResolvedValueOnce({
            rows: [
              { scope_id: SCOPE_ID, brand_id: "brand-1", status: "active" },
            ],
          })
          .mockResolvedValueOnce({
            rows: trips.map((trip) => ({
              order_id: trip.orderId,
              record: {
                ...trip,
                brandId: "brand-1",
                operatingUnitId: null,
                resourceScopeId: trip === nine ? SCOPE_ID : "other-scope",
              },
            })),
          });
        const grants = new VoiceBookingRepository({
          isEnabled: () => true,
          query,
        } as unknown as DatabaseService);
        const repo = makeRepoStub({ boundOrders: [] });
        repo.listActiveIdentityGrants =
          grants.listActiveIdentityGrants.bind(grants);
        const { run } = makePorts(repo, orders);
        expect(
          await run(
            "list_bookings",
            { hint: "明天早上九點那張預約單" },
            "scoped",
          ),
        ).toMatchObject(unique("morning"));
        expect(read).not.toHaveBeenCalledWith("foreign");
        expect(query).toHaveBeenCalledTimes(3);
      });
    });

    it.each(["明天那一趟", "松山機場"])(
      "does not infer a unique %s trip from a transient read failure",
      async (hint) => {
        const clock = vi
          .spyOn(Date, "now")
          .mockReturnValue(Date.parse("2026-12-30T16:01Z"));
        try {
          const { list, orders } = airportTrips();
          const args = { hint, status: "cancelled" };
          const ambiguous = { outcome: "needs_input", data: { bookings: [] } };
          expect(await list(args)).toMatchObject(ambiguous);

          const get = orders.get.bind(orders);
          const read = vi.spyOn(orders, "get").mockImplementation((id) => {
            if (id === "B") throw new Error("read timed out");
            return get(id);
          });
          expect(await list(args)).toMatchObject({
            outcome: "unavailable",
            retryable: true,
            data: { bookings: [] },
          });
          expect((await list({})).data.bookings).toMatchObject([
            { booking_ref: "A" },
            { booking_ref: "B", status: "unknown" },
          ]);
          read.mockRestore();
          expect(await list(args)).toMatchObject(ambiguous);
          orders.delete("B");
          expect(await list(args)).toMatchObject({
            outcome: "ok",
            data: { bookings: [{ booking_ref: "A" }] },
          });
        } finally {
          clock.mockRestore();
        }
      },
    );

    const halfMs = "2026-12-31T16:00:00.0005Z";
    const sameHalfMs = "2027-01-01T00:00:00.000500+08:00";

    it("filters and sorts reservations by the pickup shown by get_booking, never by creation time", async () => {
      const { list, get, orders } = airportTrips();
      const scheduled = {
        dispatchSemantics: "reservation",
        timingMode: "scheduled",
        serviceProductCode: "taxi_reservation",
      } as const;
      // Legacy reservations have a window but no qualification snapshot.
      orders.set(
        "A",
        makeOrder({
          ...scheduled,
          orderId: "A",
          reservationWindowStart: "2027-01-01T00:00+08:00",
        }),
      );
      orders.set(
        "B",
        makeOrder({
          ...scheduled,
          orderId: "B",
          bookingQualification: {
            timingMode: "scheduled",
            requestedAt: halfMs,
          } as BookingQualification,
        }),
      );
      const expected = [
        { booking_ref: "B", timing_mode: "scheduled", requested_at: halfMs },
        {
          booking_ref: "A",
          timing_mode: "scheduled",
          requested_at: "2026-12-31T16:00:00.000Z",
        },
      ];
      expect((await list({})).data.bookings).toMatchObject(expected);
      for (const booking of expected) {
        expect((await get(booking.booking_ref)).data).toMatchObject(booking);
      }
      expect((await list({ from: halfMs })).data.bookings).toMatchObject([
        expected[0],
      ]);
      expect(
        (await list({ from: "2027-01-01", to: halfMs })).data.bookings,
      ).toMatchObject([expected[1]]);
    });

    it.each(["2026-12-01T00:00:00.000Z", halfMs])(
      "keeps a reservation with conflicting requestedAt %s unknown",
      async (requestedAt) => {
        const { list, orders } = airportTrips();
        orders.set(
          "A",
          makeOrder({
            orderId: "A",
            dispatchSemantics: "reservation",
            timingMode: "scheduled",
            serviceProductCode: "taxi_reservation",
            reservationWindowStart: "2027-01-01T00:00+08:00",
            bookingQualification: {
              timingMode: "scheduled",
              requestedAt,
            } as BookingQualification,
          }),
        );
        expect((await list({})).data.bookings).toMatchObject([
          { booking_ref: "B" },
          { booking_ref: "A", timing_mode: null, requested_at: null },
        ]);
        expect(
          (await list({ to: "2026-12-31T16:00:01Z" })).data.bookings,
        ).toEqual([]);
      },
    );

    it.each([
      { args: { to: halfMs }, expected: "A" },
      { args: { from: halfMs }, expected: "B" },
      {
        args: { from: "2026-12-31T16:00:00.000Z", to: sameHalfMs },
        expected: "A",
      },
    ])(
      "preserves sub-millisecond bounds for $args",
      async ({ args, expected }) => {
        expect(await airportTrips().list(args)).toMatchObject({
          outcome: "ok",
          data: { bookings: [{ booking_ref: expected }] },
        });
      },
    );

    it.each(["2026-12-31T16:00:00.000501Z", "2026-12-31T16:00:00.0005000001Z"])(
      "compares pickup %s within a millisecond and respects equivalent offsets",
      async (later) => {
        const { list } = airportTrips(sameHalfMs, later);
        expect((await list({})).data.bookings).toMatchObject([
          { booking_ref: "B" },
          { booking_ref: "A" },
        ]);
        expect(await list({ from: halfMs, to: later })).toMatchObject({
          outcome: "ok",
          data: { bookings: [{ booking_ref: "A" }] },
        });
        expect(
          await list({ from: later, to: "2026-12-31T16:00:00.001Z" }),
        ).toMatchObject({
          outcome: "ok",
          data: { bookings: [{ booking_ref: "B" }] },
        });
        expect(await list({ from: halfMs, to: sameHalfMs })).toMatchObject({
          outcome: "needs_input",
          data: { bookings: [] },
        });
      },
    );

    it("orders by instant descending, ref ascending for ties, unknown times last", async () => {
      const { list } = fixture();
      const expected = ["after", "late", "a", "b", "before", "missing"].map(
        (booking_ref) => ({ booking_ref }),
      );
      expect((await list({})).data.bookings).toMatchObject(expected);
      expect((await list({})).data.bookings).toMatchObject(expected);
    });

    it("intersects inclusive Taipei dates, half-open offset instants and status without exposing missing rows", async () => {
      const { list } = fixture();
      expect(
        (
          await list({
            from: "2026-12-31T16:00Z",
            to: "2027-01-02T00:00+08:00",
          })
        ).data.bookings,
      ).toMatchObject([
        { booking_ref: "late" },
        { booking_ref: "a" },
        { booking_ref: "b" },
      ]);
      expect(
        (
          await list({
            from: "2027-01-01",
            to: "2027-01-01",
            status: "created",
          })
        ).data.bookings,
      ).toMatchObject([{ booking_ref: "late" }, { booking_ref: "a" }]);
      expect(
        (
          await list({
            from: "2027-01-01T23:30+08:00",
            to: "2027-01-01",
            hint: "信義區",
            status: "created",
          })
        ).data.bookings,
      ).toMatchObject([{ booking_ref: "late" }]);
      expect(
        await list({ from: "2027-01-01", status: "completed" }),
      ).toMatchObject({ outcome: "ok", data: { bookings: [] } });
      expect(
        (await list({ to: "2026-12-31", status: "已完成" })).data.bookings,
      ).toMatchObject([{ booking_ref: "before" }]);
    });

    it("resolves a single authorized trip only after all filters, using Taipei tomorrow at the year boundary", async () => {
      const clock = vi
        .spyOn(Date, "now")
        .mockReturnValue(Date.parse("2026-12-30T16:01Z"));
      try {
        const { list, read } = fixture();
        const hint = "明天那一趟";
        expect(await list({ hint })).toMatchObject({
          outcome: "needs_input",
          data: { bookings: [] },
        });
        expect(await list({ hint, status: "已取消" })).toMatchObject({
          outcome: "ok",
          data: { bookings: [{ booking_ref: "b", status: "cancelled" }] },
        });
        expect(
          await list({ hint, status: "cancelled", to: "2026-12-31" }),
        ).toMatchObject({ outcome: "needs_input", data: { bookings: [] } });
        expect(
          await list({ hint: "明天下午那一趟", status: "已取消" }),
        ).toMatchObject({
          outcome: "needs_input",
          data: { bookings: [] },
        });
        expect((await list({ hint: "松山機場" })).data.bookings).toMatchObject([
          { booking_ref: "late" },
        ]);
        expect((await list({ hint: "before" })).data.bookings).toMatchObject([
          { booking_ref: "before" },
        ]);
        const denied = await list({ hint: "expired" });
        expect(denied).toMatchObject({
          outcome: "needs_input",
          data: { bookings: [] },
        });
        expect(denied).toEqual(await list({ hint: "不存在" }));
        expect(read).not.toHaveBeenCalledWith("expired");
      } finally {
        clock.mockRestore();
      }
    });

    it.each([
      { from: "2026-02-29" },
      { to: "2026-12-31T09:00+99:00" },
      { from: "2027-01-02", to: "2027-01-01" },
      { status: "未知狀態" },
      { hint: "那一趟" },
      { hint: "台北車站" },
    ])("asks for clarification instead of guessing for %j", async (args) => {
      expect(await fixture().list(args)).toMatchObject({
        outcome: "needs_input",
        data: { bookings: [] },
        suggested_next_actions: ["list_bookings"],
      });
    });
  });

  it("VA-S01: reports IDENTITY_REQUIRED when the call has no bound or granted bookings yet", async () => {
    const repo = makeRepoStub({ boundOrders: [] });
    const { run } = makePorts(repo);

    const list = await run("list_bookings", {}, "exec-empty");
    expect(list.outcome).toBe("needs_identity");
    expect(list.error_code).toBe("IDENTITY_REQUIRED");
    expect(list.data.bookings).toEqual([]);
    // No domain.otp is wired in this fixture, so available_methods is empty and
    // the capability-following suggestion must not point at a tool call that
    // would immediately fail with CAPABILITY_UNAVAILABLE.
    expect(list.suggested_next_actions).toEqual(["request_handoff"]);
  });

  it("VA-R04/R08: list_bookings keeps an unreadable authorized order as status unknown, and get_booking fails closed with RESOURCE_NOT_ACCESSIBLE", async () => {
    const repo = makeRepoStub({
      boundOrders: [{ intentId: "int-missing", orderId: "ORD-MISSING" }],
    });
    const { run } = makePorts(repo, new Map());

    const detail = await run(
      "get_booking",
      { booking_ref: "ORD-MISSING" },
      "exec-missing",
    );
    expect(detail.outcome).toBe("rejected");
    expect(detail.error_code).toBe("RESOURCE_NOT_ACCESSIBLE");

    const list = await run("list_bookings", {}, "exec-missing-list");
    expect(list.outcome).toBe("ok");
    const bookings = list.data.bookings as Array<Record<string, unknown>>;
    expect(bookings).toHaveLength(1);
    expect(bookings[0]).toMatchObject({
      booking_ref: "ORD-MISSING",
      status: "unknown",
    });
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

    const intentMap = new Map<string, VoiceIntentRecord>([
      [
        "op_1",
        {
          intentId: "intent-1",
          voiceSessionId: SID,
          taskRef: "task_1",
          operationRef: "op_1",
          action: "create_owned_order",
          effect: "create_booking",
          targetResourceType: "order",
          targetResourceRef: null,
          boundOrderId: null,
          status: "committed",
        } as unknown as VoiceIntentRecord,
      ],
    ]);

    const repo = makeRepoStub({
      boundOrders: [],
      intentsByOperationRef: intentMap,
      getOperationReceipt: async () => receipt,
    });
    const { run } = makePorts(repo);

    const pendingResult = await run(
      "get_operation_status",
      { operation_ref: "op_1" },
      "exec-op-1",
    );
    expect(pendingResult.outcome).toBe("ok");
    expect(pendingResult.data).toMatchObject({
      operation_ref: "op_1",
      task_ref: "task_1",
      effect: "create_booking",
      status: "pending",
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
    const succeededResult = await run(
      "get_operation_status",
      { operation_ref: "op_1" },
      "exec-op-2",
    );
    expect(succeededResult.outcome).toBe("ok");
    expect(succeededResult.data).toMatchObject({
      operation_ref: "op_1",
      task_ref: "task_1",
      effect: "create_booking",
      status: "succeeded",
      resource_ref: "ORD-NEW-1",
    });

    // Unknown operation_ref must reject, never fabricate a status.
    const rejectedResult = await run(
      "get_operation_status",
      { operation_ref: "op_never_existed" },
      "exec-op-missing",
    );
    expect(rejectedResult.outcome).toBe("rejected");
    expect(rejectedResult.error_code).toBe("RESOURCE_NOT_ACCESSIBLE");
  });
});
