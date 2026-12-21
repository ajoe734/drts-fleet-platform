import type {
  BookingQualification,
  BookingRequirements,
  OwnedOrderRecord,
  VoiceResolvedLocation,
} from "@drts/contracts";
import type { Pool } from "pg";
import { describe, expect, it, vi } from "vitest";
import { computePayloadHash } from "../../../apps/api/src/common/idempotency/canonical-json";
import {
  OwnedMobilityRepository,
  type OwnedMobilityQueryExecutor,
} from "../../../apps/api/src/modules/owned-mobility/owned-mobility.repository";
import { newVoiceOrderDefaults } from "../../../apps/api/src/modules/owned-mobility/voice-order-preparation";
import { ServiceAreaService } from "../../../apps/api/src/modules/service-area/service-area.service";
import { assertRebookOperationProjections } from "../../integration/voice-customer-service/w7-rebook/operation-projection";
import type {
  RebookKeys,
  RebookRows,
} from "../../integration/voice-customer-service/w7-rebook/operation-readback";
import {
  captureReplacementPlan,
  assertReplacementRequirements,
  readReplacementSnapshot,
  type ReplacementObservation,
} from "../../integration/voice-customer-service/w7-rebook/replacement-requirements";

const keys: RebookKeys = {
  session: { sid: "session", callId: "call", brandId: "brand" },
  originalOrderId: "old",
  original: { intentId: "original", operationRef: "op-original" },
  cancellation: { intentId: "cancel", operationRef: "op_cancel_rebook_1" },
  replacement: { intentId: "create", operationRef: "op_new_rebook_1" },
};
const taskRef = "task_rebook_1";
const callerPhone = "synthetic-caller";
const at = "2026-12-12T01:00:00.000Z";
const validUntil = "2026-12-12T01:02:00.000Z";
const requestedAt = "2026-12-12T03:00:00.000Z";

function location(name: string, lat: number): VoiceResolvedLocation {
  return {
    rawText: name,
    selectedCandidateId: name,
    entranceId: null,
    resolutionVersion: "1",
    validUntil,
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

// Synthetic pre-confirmation input. The current qualification gate sends
// six people or a wheelchair to a human. These are serializer counterexamples,
// not a claim that taxi_reservation supplies an accessible vehicle.
const pickup = location("pickup", 25.05);
const dropoff = location("dropoff", 25.07);
const scope = { resourceScopeId: "scope", scopeVersion: 2 };
const area = new ServiceAreaService().evaluate({
  serviceProductType: "taxi_reservation",
  pickup: pickup.address,
  dropoff: dropoff.address,
  requestedAt,
});
const eligibility = {
  ...scope,
  runtimeProfileCode: "ordinary_taxi",
  serviceProductCode: "taxi_reservation",
  timingMode: "scheduled",
  timeZone: "Asia/Taipei",
  requestedAt,
  pickup,
  dropoff,
  serviceArea: { ...area, evaluatedAt: undefined },
} as const;
const needs: Omit<BookingRequirements, "validationReference"> = {
  passengerCount: 6,
  requiredCapabilities: ["wheelchair"],
  luggageCount: 1,
  luggageSize: "standard",
  bookerContact: { name: "booker", phone: callerPhone },
  passengerContact: { name: "passenger", phone: "synthetic-passenger" },
  driverContactRole: "passenger",
  policyVersion: "voice-v1:2:policy:product",
};

function proposal() {
  const payload = {
    rebook: {
      bookingRef: keys.originalOrderId,
      callId: keys.session.callId,
      product: eligibility.serviceProductCode,
      qualificationHash: computePayloadHash({
        ...eligibility,
        requirements: needs,
        callerPhone,
      }),
    },
    qualificationScope: { ...scope },
    passengerCount: needs.passengerCount,
    requiredCapabilities: [...needs.requiredCapabilities],
    productPreference: "ordinary_taxi",
  };
  return {
    voiceSessionId: keys.session.sid,
    ...keys.replacement,
    taskRef,
    effect: "create_booking",
    status: "prepared",
    resourceRefs: [keys.originalOrderId],
    policyVersion: needs.policyVersion,
    payload,
    payloadHash: computePayloadHash(payload),
  };
}

const plan = captureReplacementPlan(keys, proposal(), callerPhone);

describe("pre-confirmation replacement plan", () => {
  it("requires a distinct load for the assigned taxi reservation control", () => {
    const p = proposal();
    const capture = () =>
      captureReplacementPlan(keys, p, callerPhone, "assigned-reservation");
    expect(capture).toThrow();
    Object.assign(p.payload, {
      passengerCount: 1,
      requiredCapabilities: [],
      luggageCount: 3,
    });
    p.payloadHash = computePayloadHash(p.payload);
    expect(capture().product).toBe("taxi_reservation");
    expect(() => captureReplacementPlan(keys, p, callerPhone)).toThrow();
    for (const change of [
      { luggageCount: 2 },
      { passengerCount: 2 },
      { requiredCapabilities: ["wheelchair"] },
      { rebook: { ...p.payload.rebook, product: "taxi_realtime" } },
    ]) {
      const payload = { ...p.payload, ...change };
      expect(() =>
        captureReplacementPlan(
          keys,
          { ...p, payload, payloadHash: computePayloadHash(payload) },
          callerPhone,
          "assigned-reservation",
        ),
      ).toThrow();
    }
  });

  it("retains the selected product and requirements after the proposal changes", () => {
    const p = proposal();
    const captured = captureReplacementPlan(keys, p, callerPhone);
    p.payload.requiredCapabilities.length = 0;
    p.payload.passengerCount = 3;
    p.status = "consumed";
    expect(captured.capabilities).toEqual(["wheelchair"]);
    expect(captured.passengerCount).toBe(6);
    expect(captured.product).toBe("taxi_reservation");
    expect(() => captureReplacementPlan(keys, p, callerPhone)).toThrow(
      "already answered",
    );
  });

  it.each([
    ["wrong intent", { intentId: keys.original.intentId }],
    ["wrong operation", { operationRef: keys.cancellation.operationRef }],
    ["wrong session", { voiceSessionId: "foreign" }],
    ["wrong order", { resourceRefs: ["new"] }],
    ["modified payload", { payloadHash: "stale" }],
  ])("rejects a proposal with %s", (_, change) => {
    expect(() =>
      captureReplacementPlan(keys, { ...proposal(), ...change }, callerPhone),
    ).toThrow();
  });

  it.each([
    { passengerCount: 4 },
    { requiredCapabilities: [] },
    { requiredCapabilities: ["child_seat"] },
    { rebook: { ...proposal().payload.rebook, bookingRef: "new" } },
    { rebook: { ...proposal().payload.rebook, product: "" } },
  ])("rejects a resealed downgrade or misbinding %#", (change) => {
    const p = proposal();
    Object.assign(p.payload, change);
    p.payloadHash = computePayloadHash(p.payload);
    expect(() => captureReplacementPlan(keys, p, callerPhone)).toThrow();
  });
});

// Exercise the production INSERT serializer. Only pg I/O is simulated. Its
// JSONB parameter, not the proposal, supplies the record side of the read.
async function serializedDetail(): Promise<ReplacementObservation["detail"]> {
  const bookingQualification: BookingQualification = {
    ...eligibility,
    serviceArea: { ...area, evaluatedAt: at },
    validatedAt: at,
    validUntil,
  };
  const order = {
    ...newVoiceOrderDefaults(),
    orderId: "new",
    orderNo: "VOICE-new",
    orderDomain: "owned",
    orderSource: "phone",
    serviceBucket: "standard_taxi",
    dispatchSemantics: "reservation",
    businessDispatchSubtype: null,
    runtimeProfileCode: "ordinary_taxi",
    serviceProductCode: "taxi_reservation",
    timingMode: "scheduled",
    reservationWindowStart: requestedAt,
    reservationWindowEnd: "2026-12-12T03:15:00.000Z",
    pickup: pickup.address,
    dropoff: dropoff.address,
    passenger: needs.passengerContact,
    callId: keys.session.callId,
    voiceIntentId: keys.replacement.intentId,
    bookingActor: { type: "voice_agent", voiceSessionId: keys.session.sid },
    brandId: keys.session.brandId,
    resourceScopeId: scope.resourceScopeId,
    bookingQualification,
    bookingRequirements: {
      ...needs,
      validationReference: "11111111-1111-4111-8111-111111111111",
    },
    recordingId: null,
    luggageCount: needs.luggageCount,
    notes: null,
    complianceFlags: [],
    status: "created",
    createdAt: at,
    updatedAt: at,
  } satisfies OwnedOrderRecord & {
    brandId: string;
    resourceScopeId: string;
    bookingActor: { type: "voice_agent"; voiceSessionId: string };
  };
  const query = vi.fn<OwnedMobilityQueryExecutor["query"]>().mockResolvedValue({
    command: "INSERT",
    fields: [],
    rowCount: 1,
    oid: 0,
    rows: [{ aggregate_version: 1 }],
  });
  await new OwnedMobilityRepository().insertVoiceOrder(
    { query } as OwnedMobilityQueryExecutor,
    order,
  );
  const [sql, params] = query.mock.calls[0]!;
  expect(sql).toContain("INSERT INTO ops.phase1_owned_orders");
  const record: typeof order = JSON.parse(String(params![14]));
  return {
    order_id: String(params![0]),
    runtime_profile_code: String(params![6]),
    service_product_code: String(params![7]),
    timing_mode: String(params![9]),
    call_id: record.callId,
    voice_intent_id: record.voiceIntentId,
    record_order_id: record.orderId,
    record_session_id: record.bookingActor.voiceSessionId,
    record_brand_id: record.brandId,
    record_scope_id: record.resourceScopeId,
    record_product: record.serviceProductCode,
    record_profile: record.runtimeProfileCode,
    record_timing: record.timingMode,
    qualification: record.bookingQualification,
    requirements: record.bookingRequirements,
  };
}

// Isolated successful call in the shape of readRebookOperations. The two
// physical receipts belong to the two creations, never to the cancellation.
function operations(): RebookRows {
  const session = {
    voice_session_id: keys.session.sid,
    call_id: keys.session.callId,
  };
  const brand_id = keys.session.brandId;
  const action = "create_owned_order";
  const rows: RebookRows = {
    sessions: [{ ...session, brand_id }],
    intents: [
      {
        voice_session_id: session.voice_session_id,
        intent_id: keys.cancellation.intentId,
        operation_ref: keys.cancellation.operationRef,
        action: "cancel_booking",
        effect: "cancel_booking",
        status: "committed",
        bound_order_id: "old",
        target_resource_ref: "old",
        target_resource_type: "order",
      },
    ],
    orders: [],
    receipts: [],
    links: [],
    audits: [],
    events: [
      {
        voice_session_id: session.voice_session_id,
        operation_ref: keys.replacement.operationRef,
        event_type: "create_booking_completed",
        public_projection: {
          operation_ref: keys.replacement.operationRef,
          effect: "create_booking",
          receipt_status: "succeeded",
          status: "created",
          booking_ref: "new",
        },
      },
    ],
  };
  for (const op of [keys.original, keys.replacement]) {
    const { intentId: intent_id, operationRef: operation_ref } = op;
    const original = op === keys.original;
    const order_id = original ? "old" : "new";
    const status = original ? "cancelled" : "created";
    const command_id = "cmd-" + intent_id;
    rows.intents.push({
      voice_session_id: session.voice_session_id,
      intent_id,
      operation_ref,
      action,
      effect: "create_booking",
      status: "committed",
      target_resource_type: null,
      target_resource_ref: order_id,
      bound_order_id: order_id,
    });
    rows.orders.push({
      order_id,
      call_id: session.call_id,
      voice_intent_id: intent_id,
      status,
      aggregate_version: original ? 2 : 1,
      record_order_id: order_id,
      record_status: status,
      record_voice_session_id: session.voice_session_id,
      service_product_code: original ? "taxi_realtime" : "taxi_reservation",
    });
    rows.receipts.push({
      command_id,
      brand_id,
      call_id: session.call_id,
      intent_id,
      action,
      status: "succeeded",
      order_id,
      error_code: null,
      result_version: 1,
    });
    rows.links.push({
      ...session,
      link_id: "link-" + intent_id,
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
      call_id: session.call_id,
    });
  }
  return rows;
}

function checkout(
  details: ReplacementObservation["detail"][],
  rows = operations(),
) {
  const release = vi.fn();
  const query = vi.fn(async (sql: string, params?: unknown[]) => {
    if (sql.startsWith("BEGIN") || sql === "COMMIT") return { rows: [] };
    if (sql.includes("WITH sessions AS"))
      return { rows: [structuredClone(rows)] };
    if (sql.includes("FROM ops.phase1_owned_orders") && params)
      return { rows: structuredClone(details) };
    throw new Error("unexpected query");
  });
  const pool = { connect: async () => ({ query, release }) } as unknown as Pick<
    Pool,
    "connect"
  >;
  return { pool, query, release };
}

async function observe(): Promise<ReplacementObservation> {
  const { pool } = checkout([await serializedDetail()]);
  const receipt = {
    state: "succeeded",
    resourceType: "order",
    receiptVersion: 1,
    taskRef,
    updatedAt: at,
  } as const;
  return {
    ...(await readReplacementSnapshot(pool, keys)),
    expected: { state: "succeeded", orderId: "new" },
    cancellation: {
      ...receipt,
      operationRef: keys.cancellation.operationRef,
      actionKey: keys.cancellation.operationRef,
      effect: "cancel_booking",
      resourceRef: "old",
    },
    replacement: {
      ...receipt,
      operationRef: keys.replacement.operationRef,
      actionKey: "brand:call:create:create_owned_order",
      effect: "create_booking",
      resourceRef: "new",
    },
  };
}

describe("replacement readback on the independent pg boundary", () => {
  it("checks the serialized order against the pre-confirmation plan", async () => {
    assertReplacementRequirements(plan, [await observe()]);
  });

  it("rejects an unrelated preflight qualification even if product and needs match", async () => {
    const input = await observe();
    const other = captureReplacementPlan(keys, proposal(), "another-caller");
    expect(() => assertReplacementRequirements(other, [input])).toThrow(
      "qualification changed",
    );
  });

  it("propagates a failed detail read and discards the open transaction", async () => {
    const { pool, query, release } = checkout([]);
    query
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [operations()] })
      .mockRejectedValueOnce(new Error("detail unavailable"));
    await expect(readReplacementSnapshot(pool, keys)).rejects.toThrow(
      "detail unavailable",
    );
    expect(release).toHaveBeenCalledWith(true);
  });

  it("binds the classified new order and intent without filtering on the expected product or needs", async () => {
    const { pool, query, release } = checkout([await serializedDetail()]);
    await readReplacementSnapshot(pool, keys);
    expect(query).toHaveBeenCalledTimes(4);
    expect(query.mock.calls[0]).toEqual([
      "BEGIN ISOLATION LEVEL REPEATABLE READ, READ ONLY",
    ]);
    expect(query.mock.calls[1]![0]).toContain("WITH sessions AS");
    const [sql, params] = query.mock.calls[2]!;
    expect(params).toEqual(["new", keys.replacement.intentId]);
    expect(sql).toContain("record->'serviceProductCode' AS record_product");
    expect(sql).toContain("record->'bookingQualification' AS qualification");
    expect(sql).toContain("record->'bookingRequirements' AS requirements");
    expect(sql.split("WHERE ")[1]).toBe(
      "order_id = $1 OR voice_intent_id = $2::uuid OR record->>'orderId' = $1",
    );
    expect(query.mock.calls[3]).toEqual(["COMMIT"]);
    expect(release).toHaveBeenCalledWith(false);
  });

  it.each([0, 2])(
    "rejects %i matching records and discards the checkout",
    async (count) => {
      const { pool, release } = checkout(
        Array(count).fill(await serializedDetail()),
      );
      await expect(readReplacementSnapshot(pool, keys)).rejects.toThrow(
        "one replacement record",
      );
      expect(release).toHaveBeenCalledWith(true);
    },
  );

  it("stops before reading details when the success event identifies the original", async () => {
    const rows = operations();
    rows.events[0]!.public_projection.booking_ref = "old";
    const { pool, query, release } = checkout([await serializedDetail()], rows);
    await expect(readReplacementSnapshot(pool, keys)).rejects.toThrow(
      "verified replacement",
    );
    expect(query).toHaveBeenCalledTimes(2);
    expect(release).toHaveBeenCalledWith(true);
  });
});

describe("exact replacement order, product and qualification", () => {
  it("catches #4191's different but unrequested product even with matching operation views", async () => {
    const input = await observe();
    input.rows.orders.find((o) => o.order_id === "new")!.service_product_code =
      "enterprise_dispatch";
    assertRebookOperationProjections(keys, input);
    expect(() => assertReplacementRequirements(plan, [input])).toThrow(
      "operation product",
    );
  });

  it("checks the preflight product even when every stored product agrees on another code", async () => {
    const input = await observe();
    input.rows.orders.find((o) => o.order_id === "new")!.service_product_code =
      "enterprise_dispatch";
    Object.assign(input.detail, {
      service_product_code: "enterprise_dispatch",
      record_product: "enterprise_dispatch",
    });
    Object.assign(input.detail.qualification!, {
      serviceProductCode: "enterprise_dispatch",
    });
    expect(() => assertReplacementRequirements(plan, [input])).toThrow(
      "operation product",
    );
  });

  it.each([
    ["order_id", "old", "replacement order"],
    ["record_order_id", "old", "record order"],
    ["call_id", "another", "replacement call"],
    ["voice_intent_id", keys.original.intentId, "replacement intent"],
    ["record_session_id", "another", "record session"],
    ["record_brand_id", "another", "record brand"],
    ["record_scope_id", "another", "record scope"],
    ["service_product_code", "enterprise_dispatch", "replacement product"],
    ["record_product", "enterprise_dispatch", "record product"],
    ["runtime_profile_code", null, "profile"],
    ["record_timing", "on_demand", "record timing"],
    ["qualification", null, "missing bookingQualification"],
    ["requirements", null, "invalid bookingRequirements"],
  ] as const)("rejects a single corrupt %s", async (field, value, reason) => {
    const input = await observe();
    Object.assign(input.detail, { [field]: value });
    expect(() => assertReplacementRequirements(plan, [input])).toThrow(reason);
  });

  it.each([
    ["serviceProductCode", "taxi_realtime", "qualified product"],
    ["resourceScopeId", "other", "qualified scope"],
    ["scopeVersion", 1, "scope version"],
    ["runtimeProfileCode", "multi_taxi_direct", "profile"],
    ["timingMode", "on_demand", "timing"],
    ["validUntil", at, "expired qualification"],
    ["validatedAt", null, "qualification timestamp"],
    ["requestedAt", "2026-12-12T05:00:00.000Z", "qualification changed"],
    ["pickup", dropoff, "qualification changed"],
    [
      "serviceArea",
      { ...area, decision: "manual_review" },
      "qualification changed",
    ],
  ] as const)(
    "rejects changed bookingQualification.%s",
    async (field, value, reason) => {
      const input = await observe();
      Object.assign(input.detail.qualification!, { [field]: value });
      expect(() => assertReplacementRequirements(plan, [input])).toThrow(
        reason,
      );
    },
  );

  it.each([
    ["passengerCount", 5, "passenger count"],
    ["passengerCount", 7, "passenger count"],
    ["passengerCount", "6", "invalid bookingRequirements"],
    ["requiredCapabilities", [], "required capabilities"],
    ["requiredCapabilities", ["child_seat"], "required capabilities"],
    [
      "requiredCapabilities",
      ["wheelchair", "child_seat"],
      "required capabilities",
    ],
    ["requiredCapabilities", undefined, "invalid bookingRequirements"],
    ["requiredCapabilities", "wheelchair", "invalid bookingRequirements"],
    ["policyVersion", "stale", "policy version"],
    ["validationReference", "", "invalid bookingRequirements"],
    ["luggageCount", 0, "qualification changed"],
  ] as const)(
    "rejects changed bookingRequirements.%s (%#)",
    async (field, value, reason) => {
      const input = await observe();
      Object.assign(input.detail.requirements!, { [field]: value });
      expect(() => assertReplacementRequirements(plan, [input])).toThrow(
        reason,
      );
    },
  );

  it("refuses a valid replacement when the public response names the original", async () => {
    const input = await observe();
    input.expected = { state: "succeeded", orderId: "old" };
    expect(() => assertReplacementRequirements(plan, [input])).toThrow(
      "unexpected operation outcome",
    );
  });

  it("refuses an original receipt substituted for the new one", async () => {
    const input = await observe();
    input.replacement!.resourceRef = "old";
    expect(() => assertReplacementRequirements(plan, [input])).toThrow(
      "resourceRef",
    );
  });

  it.each(["replacement", "cancellation"] as const)(
    "rejects a %s view belonging to another task",
    async (role) => {
      const input = await observe();
      input[role]!.taskRef = "task_rebook_2";
      expect(() => assertReplacementRequirements(plan, [input])).toThrow(
        role + " task",
      );
    },
  );

  it("does not accept two copies of the same product", async () => {
    const input = await observe();
    input.rows.orders.find((o) => o.order_id === "old")!.service_product_code =
      "taxi_reservation";
    expect(() => assertReplacementRequirements(plan, [input])).toThrow(
      "not cross-product",
    );
  });
});

describe("durable replacement after replay", () => {
  it("permits independently read, reordered SQL rows and JSON object keys", async () => {
    const first = await observe();
    const replay = await observe();
    for (const rows of Object.values(replay.rows)) rows.reverse();
    const { passengerCount, ...rest } = replay.detail.requirements!;
    replay.detail.requirements = { ...rest, passengerCount };
    assertReplacementRequirements(plan, [first, replay, await observe()]);
  });

  it("requires a fresh operation snapshot and detail for each observation", async () => {
    const first = await observe();
    const replay = await observe();
    expect(() => assertReplacementRequirements(plan, [])).toThrow(
      "missing replacement observation",
    );
    expect(() => assertReplacementRequirements(plan, [first, first])).toThrow(
      "reused snapshot",
    );
    replay.detail = first.detail;
    expect(() => assertReplacementRequirements(plan, [first, replay])).toThrow(
      "reused replacement detail",
    );
  });

  it.each([{ passengerCount: 5 }, { requiredCapabilities: [] }])(
    "catches replay-only drift in %o despite identical operations",
    async (change) => {
      const first = await observe();
      const replay = await observe();
      Object.assign(replay.detail.requirements!, change);
      assertRebookOperationProjections(keys, [first, replay]);
      expect(() =>
        assertReplacementRequirements(plan, [first, replay]),
      ).toThrow(/passenger count|required capabilities/);
    },
  );

  it.each(["validationReference", "validatedAt", "evaluatedAt"] as const)(
    "freezes even a refreshed %s once persisted",
    async (field) => {
      const first = await observe();
      const replay = await observe();
      const later = "2026-12-12T01:00:02.000Z";
      if (field === "validationReference")
        replay.detail.requirements!.validationReference =
          "22222222-2222-4222-8222-222222222222";
      else if (field === "evaluatedAt")
        replay.detail.qualification!.serviceArea.evaluatedAt = later;
      else replay.detail.qualification!.validatedAt = later;
      assertReplacementRequirements(plan, [replay]);
      expect(() =>
        assertReplacementRequirements(plan, [first, replay]),
      ).toThrow("replacement changed on replay");
    },
  );
});
