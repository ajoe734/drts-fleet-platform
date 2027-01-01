/**
 * VOICE-READBACK-LENGTH-20261224, real PostgreSQL: what is read back, what is
 * stored with the confirmation and what the order contains are the same trip.
 * See ../voice-location-select-missed-20261223/postgres-call.ts for what is
 * real. Only the geocoding provider, the model and the audio are synthetic.
 *
 * Skipped without UV_BOOKING_TEST_DATABASE_URL. A skip is not evidence.
 */
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import type { VoiceLocationClues } from "@drts/contracts";
import type { DatabaseService } from "../../../apps/api/src/common/db";
import { ServiceProductRepository } from "../../../apps/api/src/modules/service-product/service-product.repository";
import { ServiceProductService } from "../../../apps/api/src/modules/service-product/service-product.service";
import type { UpdateServiceProductCommand } from "../../../apps/api/src/modules/service-product/service-product.types";
import { VoiceBookingDraftService } from "../../../apps/api/src/modules/voice-booking/voice-booking-draft.service";
import {
  estimateReadbackMs,
  MAX_READBACK_MS,
  VoiceConfirmationService,
} from "../../../apps/api/src/modules/voice-booking/voice-confirmation.service";
import {
  connectionString,
  createCallHarness,
} from "../voice-location-select-missed-20261223/postgres-call";
import { DROPOFF, LONG, PICKUP, place, trip, type Field } from "./fixture";
import { LOOKS } from "./offline-call";

/** Taipei wall clock, written independently of the production formatter. */
const heardTime = (iso: string) => {
  const [, month, day, hour, minute] = new Date(Date.parse(iso) + 8 * 3_600_000)
    .toISOString()
    .match(/-(\d\d)-(\d\d)T(\d\d):(\d\d)/)!
    .map(Number) as [number, number, number, number, number];
  return new RegExp(
    `${month}月${day}日\\S\\S${hour > 12 ? hour - 12 : hour}點${minute ? `${minute}分` : ""}`,
  );
};

describe.skipIf(!connectionString)(
  "readback, confirmation and order agree (PostgreSQL)",
  () => {
    const h = createCallHarness();
    type Call = Awaited<ReturnType<typeof h.startCall>>;

    /** The catalog in the database, over its own connections, as every API
     * instance has it. `beforeCommit` holds back a change. */
    const catalogRepository = (beforeCommit?: Promise<void>) =>
      new ServiceProductRepository({
        isEnabled: () => true,
        query: (sql: string, values?: unknown[]) => h.read().query(sql, values),
        connect: async () => {
          const client = await h.read().connect();
          return new Proxy(client, {
            get(target, key) {
              if (key === "query")
                return async (sql: string, values?: unknown[]) => {
                  if (sql === "COMMIT") await beforeCommit;
                  return target.query(sql, values);
                };
              const value = Reflect.get(target, key);
              return typeof value === "function" ? value.bind(target) : value;
            },
          });
        },
      } as unknown as DatabaseService);
    /** The instance where a platform admin edits the catalog. */
    const admin = (beforeCommit?: Promise<void>) =>
      new ServiceProductService(
        { recordAuditLog: () => undefined } as never,
        catalogRepository(beforeCommit),
      );
    /** The instance that serves the call: the harness's own service, which
     * otherwise keeps its catalog in memory, reads the database here. */
    const live = { repository: catalogRepository() } as {
      repository: ServiceProductRepository;
      service: ServiceProductService;
    };
    let realtimeId = "";
    const offerTaxis = async (
      change: UpdateServiceProductCommand,
      beforeCommit?: Promise<void>,
    ) => {
      await admin(beforeCommit).updateServiceProduct(realtimeId, change);
    };
    const offer = (
      defaultBillingMode: "meter" | "fixed_fare" | "tenant_invoice",
      meterRequired: boolean,
      fixedFareAllowed: boolean,
    ) => ({ defaultBillingMode, meterRequired, fixedFareAllowed });
    /** Ways to offer an immediate taxi. Only `meter` can be put into words. */
    const OFFER = {
      meter: offer("meter", true, false),
      fixed_fare: offer("fixed_fare", false, true),
      "meter or fixed": offer("meter", true, true),
      invoice: offer("tenant_invoice", false, true),
      "optional meter": offer("meter", false, false),
      "optional meter or fixed": offer("meter", false, true),
      "fixed, one licence": {
        ...offer("fixed_fare", false, true),
        allowedLicenseTypes: ["multi_purpose_taxi"],
      },
    } satisfies Record<string, UpdateServiceProductCommand>;
    type Offer = keyof typeof OFFER;
    const sellTaxisBy = (mode: Offer, beforeCommit?: Promise<void>) =>
      offerTaxis(
        { allowedLicenseTypes: ["taxi", "multi_purpose_taxi"], ...OFFER[mode] },
        beforeCommit,
      );

    const sellTaxis = (active: boolean) => offerTaxis({ active });
    const allowTaxis = async (active: boolean, effectiveUntil?: string) => {
      await admin().upsertRuntimeProfilePolicy({
        runtimeProfileCode: "ordinary_taxi",
        serviceProductCode: "taxi_realtime",
        active,
        effectiveFrom: "2026-01-01T00:00:00.000Z",
        effectiveUntil: effectiveUntil ?? null,
      });
    };

    beforeAll(async () => {
      await h.open();
      for (const code of ["taxi_realtime", "taxi_reservation"] as const) {
        const { serviceProductId } = await admin().createServiceProduct({
          serviceProductType: code,
          displayName: code,
          timing: code === "taxi_realtime" ? "realtime" : "reservation",
          active: true,
          defaultBillingMode: "meter",
        });
        if (code === "taxi_realtime") realtimeId = serviceProductId;
        await admin().upsertRuntimeProfilePolicy({
          runtimeProfileCode: "ordinary_taxi",
          serviceProductCode: code,
          active: true,
          effectiveFrom: "2026-01-01T00:00:00.000Z",
        });
      }
      const read =
        ServiceProductService.prototype.prepareRuntimeProfileServiceProduct;
      vi.spyOn(
        ServiceProductService.prototype,
        "prepareRuntimeProfileServiceProduct",
      ).mockImplementation(function (this: ServiceProductService, ...args) {
        live.service = Object.assign(this, { repository: live.repository });
        return read.apply(this, args);
      });
    }, 60_000);
    afterEach(async () => {
      await sellTaxisBy("meter");
      await sellTaxis(true);
      await allowTaxis(true);
    });
    afterAll(async () => {
      vi.restoreAllMocks();
      await h.close();
    }, 60_000);

    async function stop(
      c: Call,
      field: Field,
      clues?: VoiceLocationClues,
      address = field === "pickup" ? PICKUP : DROPOFF,
      taskRef?: string,
      metadata?: Record<string, unknown>,
    ) {
      c.geo.answers[field] = [
        place(field === "pickup" ? "P" : "D", address, metadata),
      ];
      const found = await c.resolve({
        mode: "search",
        field,
        description: field === "pickup" ? "上車地點" : "下車地點",
        ...(clues ? { clues } : {}),
        ...(taskRef ? { task_ref: taskRef } : {}),
      });
      const data = found.data as {
        location_task_ref: string;
        resolution_version: number;
        task_ref: string;
        candidates: { candidate_ref: string }[];
      };
      const selected = await c.select({
        field,
        taskRef: data.task_ref,
        locationTaskRef: data.location_task_ref,
        version: data.resolution_version,
        candidateRefs: data.candidates.map((x) => x.candidate_ref),
      });
      expect(selected.outcome, JSON.stringify(selected)).toBe("ok");
      return {
        ref: String(selected.data.location_ref),
        row: data.location_task_ref,
        task: data.task_ref,
        version: Number(selected.data.resolution_version),
      };
    }

    /** Present, then check the words in all three places they are kept. */
    async function present(
      c: Call,
      prepared: { data: Record<string, unknown> },
    ) {
      const proposalRef = String(prepared.data.proposal_ref);
      const shown = await c.present(proposalRef);
      expect(shown.outcome, JSON.stringify(shown)).toBe("ok");
      const heard = String(shown.data.authoritative_readback);
      const { rows } = await h.read().query(
        `SELECT p.authoritative_readback AS proposal, p.payload,
                c.evidence->>'authoritativeReadback' AS confirmation,
                c.snapshot_hash = p.payload_hash AS sealed
           FROM voice.confirmation c JOIN voice.proposal p USING (proposal_id)
          WHERE c.confirmation_id = $1`,
        [shown.data.confirmation_id],
      );
      expect(rows).toEqual([
        {
          proposal: heard,
          confirmation: heard,
          sealed: true,
          payload: expect.any(Object),
        },
      ]);
      expect(estimateReadbackMs(heard)).toBeLessThanOrEqual(MAX_READBACK_MS);
      return { proposalRef, heard, id: String(shown.data.confirmation_id) };
    }

    const order = async (c: Call) => {
      const { rows } = await h
        .read()
        .query("SELECT record FROM ops.phase1_owned_orders WHERE call_id=$1", [
          c.callId,
        ]);
      expect(rows).toHaveLength(1);
      return rows[0].record as Record<string, any>;
    };
    const confirmations = async (c: Call) =>
      (
        await h
          .read()
          .query(
            "SELECT count(*)::int AS n FROM voice.confirmation WHERE voice_session_id=$1 AND proposal_id IS NOT NULL",
            [c.sid],
          )
      ).rows[0].n as number;

    it("books a reservation whose stops repeat their own roads", async () => {
      const c = await h.startCall();
      const pickup = await stop(c, "pickup", {
        road_names: ["中山路"],
        entrance_description: "中山路一百號",
      });
      const dropoff = await stop(c, "dropoff", { road_names: ["中央路"] });
      const pickupAt = new Date(Date.now() + 6 * 3_600_000).toISOString();
      const booked = await c.book(pickup.ref, dropoff.ref, {
        timing: {
          mode: "scheduled",
          pickup_at: pickupAt,
          time_zone: "Asia/Taipei",
        },
        passenger_count: 2,
      });
      expect(booked.outcome, JSON.stringify(booked)).toBe("ok");
      const { heard, proposalRef, id } = await present(c, booked);
      expect(heard).not.toContain("乘客描述");
      expect(heard).not.toMatch(/費率|跳表|計費/u);
      const done = await c.answer(proposalRef, id, "confirm");
      expect(done.outcome, JSON.stringify(done)).toBe("ok");

      const saved = await order(c);
      // The driver keeps every word, the caller heard the same address.
      expect(saved.pickup.address).toBe(
        `${PICKUP}（乘客描述：中山路一百號、道路：中山路）`,
      );
      expect(saved.dropoff.address).toBe(
        `${DROPOFF}（乘客描述：道路：中央路）`,
      );
      expect(heard).toContain(PICKUP);
      expect(heard).toContain(DROPOFF);
      expect(saved.bookingRequirements.passengerCount).toBe(2);
      expect(heard).toContain("乘客 2 位");
      expect(Date.parse(saved.reservationWindowStart)).toBe(
        Date.parse(pickupAt),
      );
      expect(heard).toMatch(heardTime(saved.reservationWindowStart));
    });

    const FARE = "，預估費率依跳表計費。";

    it("books an immediate ride by the meter, as the caller was told", async () => {
      const c = await h.startCall();
      const { heard, proposalRef, id } = await present(
        c,
        await c.book(
          (await stop(c, "pickup")).ref,
          (await stop(c, "dropoff")).ref,
        ),
      );
      expect(heard).toContain(`乘客 1 位${FARE}`);
      const done = await c.answer(proposalRef, id, "confirm");
      expect(done.outcome, JSON.stringify(done)).toBe("ok");
      // An assignment is `metered` when the order has no fixed price.
      expect(await order(c)).toMatchObject({
        serviceProductCode: "taxi_realtime",
        runtimeProfileCode: "ordinary_taxi",
        timingMode: "on_demand",
        fixedPrice: false,
        quotedFare: null,
        quotedFareSource: null,
        manualFareOverride: null,
      });
    });

    /** An immediate ride whose summary promised the meter, not yet answered. */
    async function hearMeter(call?: Call, taskRef?: string) {
      const ride = await hearRide(call, taskRef);
      expect(ride.heard).toContain(FARE);
      return ride;
    }
    /** An immediate ride at the price of the moment, not yet answered. */
    async function hearRide(call?: Call, taskRef?: string) {
      const c = call ?? (await h.startCall());
      const pickup = await stop(c, "pickup", undefined, PICKUP, taskRef);
      const dropoff = await stop(c, "dropoff", undefined, DROPOFF, taskRef);
      const prepared = await c.book(
        pickup.ref,
        dropoff.ref,
        taskRef ? { task_ref: taskRef } : {},
      );
      const heard = await present(c, prepared);
      const task = String(prepared.data.task_ref);
      return { c, pickup, dropoff, task, ...heard };
    }
    /** What the database says about a summary and its answer. */
    const stateOf = async (c: Call, confirmationId: string) =>
      (
        await h.read().query(
          `SELECT p.status AS proposal, c.state AS confirmation,
                  s.confirmation_state AS session,
                  s.active_confirmation_id AS slot
             FROM voice.confirmation c
             JOIN voice.proposal p USING (proposal_id)
             JOIN voice.session s ON s.voice_session_id = c.voice_session_id
            WHERE c.confirmation_id = $1 AND c.voice_session_id = $2`,
          [confirmationId, c.sid],
        )
      ).rows[0] as Record<string, string | null>;
    const RETIRED = {
      proposal: "invalidated",
      confirmation: "invalidated",
      session: "invalidated",
      slot: null,
    };
    async function expectRefused(
      { c, id, task }: Awaited<ReturnType<typeof hearMeter>>,
      done: unknown,
    ) {
      expect(done).toMatchObject({
        outcome: "rejected",
        error_code: "PROPOSAL_EXPIRED",
        suggested_next_actions: ["prepare_booking"],
        data: { revalidation_required: true, task_ref: task },
      });
      expect((await c.counts()).orders).toBe(0);
      expect(await stateOf(c, id)).toEqual(RETIRED);
    }
    /** Runs `during` once the next confirmation has checked the product, and
     * before it writes the order. */
    function afterQualification(during: () => Promise<void>) {
      const qualify = VoiceBookingDraftService.prototype.qualifyResolved;
      const spy = vi
        .spyOn(VoiceBookingDraftService.prototype, "qualifyResolved")
        .mockImplementation(async function (
          this: VoiceBookingDraftService,
          ...args
        ) {
          spy.mockRestore();
          const result = await qualify.apply(this, args);
          await during();
          return result;
        });
    }
    /** Another connection waits for, or holds, a lock on the products. */
    const productLocks = async (granted: boolean, mode = "%") =>
      (
        await h.read().query(
          `SELECT count(*)::int AS n FROM pg_locks
            WHERE relation = 'ops.phase1_service_products'::regclass
              AND granted = $1 AND mode LIKE $2`,
          [granted, mode],
        )
      ).rows[0].n as number;
    const until = (ready: () => Promise<boolean>) =>
      vi.waitFor(async () => expect(await ready()).toBe(true), {
        timeout: 4_000,
        interval: 20,
      });

    it("retires a summary whose price has changed, and only that one", async () => {
      const c = await h.startCall();
      const other = await c.tool({
        name: "prepare_customer_case",
        args: {
          mode: "create",
          category: "general_inquiry",
          description: "詢問遺失物",
        },
      });
      expect(other.outcome, JSON.stringify(other)).toBe("ok");
      const ride = await hearMeter(c);
      const { id, proposalRef, task, pickup, dropoff } = ride;
      await sellTaxisBy("fixed_fare");
      await expectRefused(ride, await c.answer(proposalRef, id, "confirm"));

      // At once, without a new summary: it can be neither played nor accepted.
      const played = await confirmations(c);
      expect(await c.present(proposalRef)).toMatchObject({
        outcome: "rejected",
        error_code: "PROPOSAL_EXPIRED",
      });
      expect(await confirmations(c)).toBe(played);
      expect(
        await c.direct({
          name: "respond_to_confirmation",
          args: { proposal_ref: proposalRef, decision: "confirm" },
        }),
      ).toMatchObject({
        outcome: "rejected",
        error_code: "CONFIRMATION_NOT_ARMED",
      });
      expect(await stateOf(c, id)).toEqual(RETIRED);
      expect((await c.counts()).orders).toBe(0);

      // The other request of this call is untouched and can still be heard.
      const asked = await present(c, other);
      expect(await stateOf(c, asked.id)).toEqual({
        proposal: "awaiting_confirmation",
        confirmation: "readback_playing",
        session: "readback_playing",
        slot: asked.id,
      });

      // The same task hears a summary without that promise, and only an
      // answer to the new summary books the ride.
      const again = await present(
        c,
        await c.book(pickup.ref, dropoff.ref, { task_ref: task }),
      );
      expect(again.proposalRef).not.toBe(proposalRef);
      expect(again.heard).toContain(PICKUP);
      expect(again.heard).toContain(DROPOFF);
      expect(again.heard).not.toMatch(/費率|跳表|計費/u);
      expect((await c.counts()).orders).toBe(0);
      const made = await c.answer(again.proposalRef, again.id, "confirm");
      expect(made.outcome, JSON.stringify(made)).toBe("ok");
      expect((await c.counts()).orders).toBe(1);
    });

    it("retires nothing when that cannot be stored", async () => {
      const { c, id, proposalRef } = await hearMeter();
      await sellTaxisBy("fixed_fare");
      const update = h.repository.updateProposalStatus.bind(h.repository);
      const spy = vi
        .spyOn(h.repository, "updateProposalStatus")
        .mockImplementation(async (proposalId, status, tx) => {
          await update(proposalId, status, tx);
          if (status === "invalidated") throw new Error("connection lost");
        });
      try {
        const done = await c
          .answer(proposalRef, id, "confirm")
          .catch((error: Error) => ({ outcome: error.message }));
        expect(done.outcome).not.toBe("ok");
      } finally {
        spy.mockRestore();
      }
      expect((await c.counts()).orders).toBe(0);
      expect(await stateOf(c, id)).toEqual({
        proposal: "awaiting_confirmation",
        confirmation: "awaiting_answer",
        session: "awaiting_answer",
        slot: id,
      });
    });

    /** Which price the caller heard, and which one replaces it. */
    describe.each([
      ["meter", "fixed_fare"],
      ["fixed_fare", "meter"],
      ["fixed_fare", "meter or fixed"],
      ["meter or fixed", "fixed_fare"],
    ] as const)("a summary for %s, then %s", (heardMode, nextMode) => {
      async function hear() {
        await sellTaxisBy(heardMode);
        const ride = await hearRide();
        expect(ride.heard.includes(FARE)).toBe(heardMode === "meter");
        return ride;
      }

      it("keeps the price until the confirmed order is stored", async () => {
        const { c, id, proposalRef } = await hear();
        let changed = false;
        let ordersAtChange = -1;
        let change = Promise.resolve();
        afterQualification(async () => {
          change = sellTaxisBy(nextMode).then(async () => {
            changed = true;
            ordersAtChange = (await c.counts()).orders;
          });
          await until(async () => changed || (await productLocks(false)) > 0);
        });
        const done = await c.answer(proposalRef, id, "confirm");
        await change;
        expect(done.outcome, JSON.stringify(done)).toBe("ok");
        expect((await c.counts()).orders).toBe(1);
        expect(ordersAtChange).toBe(1);
        const now = await live.repository.findRuntimeContext(
          "ordinary_taxi",
          "taxi_realtime",
        );
        expect(now.record).toMatchObject(OFFER[nextMode]);
      });

      it("waits for a price change that began first, then refuses", async () => {
        const ride = await hear();
        let commit = () => {};
        const change = sellTaxisBy(
          nextMode,
          new Promise((resolve) => (commit = resolve)),
        );
        await until(
          async () => (await productLocks(true, "ShareRowExclusiveLock")) > 0,
        );
        let answered = false;
        const answer = ride.c
          .answer(ride.proposalRef, ride.id, "confirm")
          .finally(() => (answered = true));
        await until(async () => answered || (await productLocks(false)) > 0);
        commit();
        await change;
        await expectRefused(ride, await answer);
      });

      it("does not trust an older price that another call read back late", async () => {
        const ride = await hear();
        const before = await live.repository.findRuntimeContext(
          "ordinary_taxi",
          "taxi_realtime",
        );
        await sellTaxisBy(nextMode);
        afterQualification(async () => {
          vi.spyOn(live.repository, "findRuntimeContext").mockResolvedValueOnce(
            before,
          );
          await live.service.prepareRuntimeProfileServiceProduct(
            "ordinary_taxi",
            "taxi_realtime",
          );
          expect(
            live.service.getRuntimeServiceProductByType("taxi_realtime"),
          ).toMatchObject(OFFER[heardMode]);
        });
        await expectRefused(
          ride,
          await ride.c.answer(ride.proposalRef, ride.id, "confirm"),
        );
      });
    });

    /** Ways to end the meter for this ride, and what the caller is offered. */
    const NEW_PRICE = {
      error_code: "PROPOSAL_EXPIRED",
      suggested_next_actions: ["prepare_booking"],
    };
    const NOT_SOLD = {
      error_code: "CAPABILITY_UNAVAILABLE",
      suggested_next_actions: ["request_handoff"],
    };
    const ENDS: [string, () => Promise<unknown>, typeof NEW_PRICE][] = [
      ["a fixed price", () => sellTaxisBy("fixed_fare"), NEW_PRICE],
      ["a product that is switched off", () => sellTaxis(false), NOT_SOLD],
      ["a policy that is switched off", () => allowTaxis(false), NOT_SOLD],
      [
        "a fixed price and no product",
        () => sellTaxisBy("fixed_fare").then(() => sellTaxis(false)),
        NOT_SOLD,
      ],
    ];
    /** An immediate ride that is prepared and not played yet. */
    async function prepareMeter(call?: Call) {
      const c = call ?? (await h.startCall());
      const pickup = await stop(c, "pickup");
      const dropoff = await stop(c, "dropoff");
      const prepared = await c.book(pickup.ref, dropoff.ref);
      expect(prepared.data.authoritative_readback).toContain(FARE);
      return {
        c,
        pickup,
        dropoff,
        task: String(prepared.data.task_ref),
        proposalRef: String(prepared.data.proposal_ref),
      };
    }
    const proposalStatus = async (proposalRef: string) =>
      (
        await h
          .read()
          .query("SELECT status FROM voice.proposal WHERE proposal_ref=$1", [
            proposalRef,
          ])
      ).rows[0].status as string;
    /** Neither playing nor answering it again can lead to an order. */
    async function expectUnusable(c: Call, proposalRef: string) {
      const played = await confirmations(c);
      expect(await c.direct(presentCall(proposalRef))).toMatchObject({
        outcome: "rejected",
        error_code: "PROPOSAL_EXPIRED",
      });
      expect(await confirmations(c)).toBe(played);
      expect(
        await c.direct({
          name: "respond_to_confirmation",
          args: { proposal_ref: proposalRef, decision: "confirm" },
        }),
      ).toMatchObject({
        outcome: "rejected",
        error_code: "CONFIRMATION_NOT_ARMED",
      });
      expect((await c.counts()).orders).toBe(0);
    }
    /** The request behind a summary, with the results stored for it. */
    const requestOf = async (proposalRef: string) =>
      (
        await h.read().query(
          `SELECT i.status, (SELECT jsonb_agg(e.public_projection)
              FROM voice.application_event e
             WHERE e.voice_session_id = i.voice_session_id
               AND e.operation_ref = i.operation_ref) AS events
             FROM voice.intent i JOIN voice.proposal p USING (intent_id)
            WHERE p.proposal_ref = $1`,
          [proposalRef],
        )
      ).rows;
    /** The answer found that the ride is no longer sold: a person takes over,
     * the failure is kept and the summary cannot be used again. */
    async function expectNotSold(
      { c, id, proposalRef }: { c: Call; id: string; proposalRef: string },
      done: unknown,
    ) {
      const failure = {
        effect: "create_booking",
        error_code: "CAPABILITY_UNAVAILABLE",
        receipt_status: "failed",
      };
      expect(done).toMatchObject({
        outcome: "rejected",
        ...NOT_SOLD,
        data: failure,
      });
      expect(await stateOf(c, id)).toEqual(RETIRED);
      expect(await requestOf(proposalRef)).toMatchObject([
        { status: "failed", events: [failure] },
      ]);
      await expectUnusable(c, proposalRef);
    }
    /** Without the media worker, which remembers what the API refused. */
    const presentCall = (proposal_ref: string) => ({
      name: "present_confirmation" as const,
      args: { proposal_ref },
    });

    it.each(ENDS)(
      "never plays a promise that %s has ended",
      async (_, end, offer) => {
        const { c, task, proposalRef } = await prepareMeter();
        await end();
        expect(await c.direct(presentCall(proposalRef))).toMatchObject({
          outcome: "rejected",
          ...offer,
          data: { revalidation_required: true, task_ref: task },
        });
        expect(await confirmations(c)).toBe(0);
        expect(await proposalStatus(proposalRef)).toBe("invalidated");
        await expectUnusable(c, proposalRef);

        // The old summary stays closed when the meter returns. The same task
        // can be prepared again, and only that summary books the ride.
        await sellTaxisBy("meter");
        await sellTaxis(true);
        await allowTaxis(true);
        await expectUnusable(c, proposalRef);
        const again = await hearMeter(c, task);
        expect(again.proposalRef).not.toBe(proposalRef);
        const made = await c.answer(again.proposalRef, again.id, "confirm");
        expect(made.outcome, JSON.stringify(made)).toBe("ok");
        expect((await c.counts()).orders).toBe(1);
      },
    );

    it.each(ENDS)(
      "retires a played promise at the answer after %s",
      async (_, end, offer) => {
        const ride = await hearMeter();
        const { c, id, proposalRef, task } = ride;
        await end();
        const done = await c.answer(proposalRef, id, "confirm");
        if (offer === NOT_SOLD) return expectNotSold(ride, done);
        expect(done).toMatchObject({
          outcome: "rejected",
          ...offer,
          data: { revalidation_required: true, task_ref: task },
        });
        expect(await stateOf(c, id)).toEqual(RETIRED);
        // The request itself has failed only when the taxi is no longer sold.
        expect(await requestOf(proposalRef)).toMatchObject([
          { status: expect.not.stringMatching("failed"), events: null },
        ]);
        await expectUnusable(c, proposalRef);
      },
    );

    it.each(ENDS)(
      "does not repeat a played promise after %s",
      async (_, end, offer) => {
        const { c, id, proposalRef } = await hearMeter();
        await end();
        expect(await c.direct(presentCall(proposalRef))).toMatchObject({
          outcome: "rejected",
          ...offer,
        });
        expect(await stateOf(c, id)).toEqual(RETIRED);
        await expectUnusable(c, proposalRef);
      },
    );

    const unreadable = () =>
      vi
        .spyOn(live.repository, "findRuntimeContext")
        .mockRejectedValueOnce(new Error("connection lost"));
    /** The stops of the B01 call, as booking-caller.test.mjs has them. */
    const B01 = {
      pickup: "示例市信義區松壽路20號",
      dropoff: "示例市南港區園區街3號",
    };
    /** An immediate ride whose summary cannot say how it is charged: another
     * price applied, or the price could not be read. */
    async function prepareSilent(
      why: "another price" | "unreadable",
      mode: Offer = "fixed_fare",
    ) {
      const c = await h.startCall();
      const pickup = await stop(c, "pickup", undefined, B01.pickup);
      const dropoff = await stop(c, "dropoff", undefined, B01.dropoff);
      if (why === "unreadable") unreadable();
      else await sellTaxisBy(mode);
      const prepared = await c.book(pickup.ref, dropoff.ref);
      expect(prepared.outcome, JSON.stringify(prepared)).toBe("ok");
      expect(prepared.data.authoritative_readback).toBe(
        `請確認本次即時叫車：上車地點 ${B01.pickup}，下車地點 ${B01.dropoff}，乘客 1 位。如果資料正確請告訴我確認。`,
      );
      return {
        c,
        pickup,
        dropoff,
        prepared,
        task: String(prepared.data.task_ref),
        proposalRef: String(prepared.data.proposal_ref),
      };
    }
    /** The same request hears a new summary, and only that answer books. */
    async function expectBookedAgain(
      {
        c,
        pickup,
        dropoff,
        task,
        proposalRef,
      }: Awaited<ReturnType<typeof prepareSilent>>,
      fare = FARE,
    ) {
      await expectUnusable(c, proposalRef);
      const again = await c.book(pickup.ref, dropoff.ref, { task_ref: task });
      expect(again.data.task_ref).toBe(task);
      const heard = await present(c, again);
      expect(heard.proposalRef).not.toBe(proposalRef);
      expect(heard.heard).toBe(
        `請確認本次即時叫車：上車地點 ${B01.pickup}，下車地點 ${B01.dropoff}，乘客 1 位${fare}如果資料正確請告訴我確認。`,
      );
      expect((await c.counts()).orders).toBe(0);
      const made = await c.answer(heard.proposalRef, heard.id, "confirm");
      expect(made.outcome, JSON.stringify(made)).toBe("ok");
      expect((await c.counts()).orders).toBe(1);
      expect(await order(c)).toMatchObject({
        serviceProductCode: "taxi_realtime",
        timingMode: "on_demand",
        fixedPrice: false,
        quotedFare: null,
      });
    }

    it.each(["another price", "unreadable"] as const)(
      "never plays a summary without the fare once the meter applies (%s)",
      async (why) => {
        const ride = await prepareSilent(why);
        await sellTaxisBy("meter");
        expect(
          await ride.c.direct(presentCall(ride.proposalRef)),
        ).toMatchObject({
          outcome: "rejected",
          ...NEW_PRICE,
          data: { revalidation_required: true, task_ref: ride.task },
        });
        expect(await confirmations(ride.c)).toBe(0);
        expect(await proposalStatus(ride.proposalRef)).toBe("invalidated");
        await expectBookedAgain(ride);
      },
    );

    /** Runs `change` when the readback is over and stored as such. The caller
     * has not answered yet. */
    function onceHeard(c: Call, id: string, change: () => Promise<void>) {
      const complete =
        VoiceConfirmationService.prototype.markProposalReadbackCompleted;
      const spy = vi
        .spyOn(
          VoiceConfirmationService.prototype,
          "markProposalReadbackCompleted",
        )
        .mockImplementation(async function (
          this: VoiceConfirmationService,
          ...args
        ) {
          spy.mockRestore();
          const done = await complete.apply(this, args);
          expect(await stateOf(c, id)).toMatchObject({
            confirmation: "awaiting_answer",
            slot: id,
          });
          await change();
          return done;
        });
    }

    it("refuses the answer when the meter applies after the readback", async () => {
      const ride = await prepareSilent("another price");
      const { id } = await present(ride.c, ride.prepared);
      onceHeard(ride.c, id, () => sellTaxisBy("meter"));
      await expectRefused(
        { ...ride, id, heard: "" },
        await ride.c.answer(ride.proposalRef, id, "confirm"),
      );
      await expectBookedAgain(ride);
    });

    it("does not repeat a summary without the fare once the meter applies", async () => {
      const ride = await prepareSilent("another price");
      const { id } = await present(ride.c, ride.prepared);
      await sellTaxisBy("meter");
      expect(await ride.c.direct(presentCall(ride.proposalRef))).toMatchObject({
        outcome: "rejected",
        ...NEW_PRICE,
      });
      expect(await stateOf(ride.c, id)).toEqual(RETIRED);
      await expectBookedAgain(ride);
    });

    it("does not take an unknown fare for the meter", async () => {
      const ride = await prepareSilent("unreadable");
      unreadable();
      expect(await ride.c.direct(presentCall(ride.proposalRef))).toMatchObject({
        outcome: "unavailable",
        suggested_next_actions: ["present_confirmation", "request_handoff"],
      });
      expect(await confirmations(ride.c)).toBe(0);
      expect(await proposalStatus(ride.proposalRef)).toBe("prepared");

      // The catalog is back with another price. Nothing shows what the summary
      // was prepared on, so a later change could not be found: prepare it again.
      await sellTaxisBy("fixed_fare");
      expect(await ride.c.direct(presentCall(ride.proposalRef))).toMatchObject({
        outcome: "rejected",
        ...NEW_PRICE,
        data: { revalidation_required: true, task_ref: ride.task },
      });
      expect(await confirmations(ride.c)).toBe(0);
      expect(await proposalStatus(ride.proposalRef)).toBe("invalidated");
      await expectBookedAgain(ride, "。");
    });

    /** Both offers are sold and neither can be put into words, so the caller
     * hears the same sentence. The agreement is still not the same: another way
     * to charge, or other cars. The last five change a single field. */
    describe.each([
      ["fixed_fare", "meter or fixed"],
      ["meter or fixed", "fixed_fare"],
      ["fixed_fare", "invoice"],
      ["optional meter", "optional meter or fixed"],
      ["optional meter or fixed", "optional meter"],
      ["meter or fixed", "optional meter or fixed"],
      ["fixed_fare", "fixed, one licence"],
    ] as const)("%s becomes %s, both without words", (before, after) => {
      const change = async () => {
        await sellTaxisBy(after);
        const { record } = await live.repository.findRuntimeContext(
          "ordinary_taxi",
          "taxi_realtime",
        );
        expect(record).toMatchObject({ active: true, ...OFFER[after] });
      };

      it("before the summary is played", async () => {
        const ride = await prepareSilent("another price", before);
        await change();
        expect(
          await ride.c.direct(presentCall(ride.proposalRef)),
        ).toMatchObject({
          outcome: "rejected",
          ...NEW_PRICE,
          data: { revalidation_required: true, task_ref: ride.task },
        });
        expect(await confirmations(ride.c)).toBe(0);
        expect(await proposalStatus(ride.proposalRef)).toBe("invalidated");
        await expectBookedAgain(ride, "。");
      });

      it("between the readback and the answer", async () => {
        const ride = await prepareSilent("another price", before);
        const { id } = await present(ride.c, ride.prepared);
        onceHeard(ride.c, id, change);
        await expectRefused(
          { ...ride, id, heard: "" },
          await ride.c.answer(ride.proposalRef, id, "confirm"),
        );
        await expectBookedAgain(ride, "。");
      });

      it("before the summary is repeated", async () => {
        const ride = await prepareSilent("another price", before);
        const { id } = await present(ride.c, ride.prepared);
        await change();
        expect(
          await ride.c.direct(presentCall(ride.proposalRef)),
        ).toMatchObject({ outcome: "rejected", ...NEW_PRICE });
        expect(await stateOf(ride.c, id)).toEqual(RETIRED);
        await expectBookedAgain(ride, "。");
      });

      it("and the service ends as well", async () => {
        const ride = await prepareSilent("another price", before);
        const heard = { ...ride, ...(await present(ride.c, ride.prepared)) };
        onceHeard(ride.c, heard.id, async () => {
          await change();
          await allowTaxis(false);
        });
        await expectNotSold(
          heard,
          await ride.c.answer(ride.proposalRef, heard.id, "confirm"),
        );
      });
    });

    it.each(Object.keys(OFFER) as Offer[])(
      "books an unchanged offer once: %s",
      async (mode) => {
        await sellTaxisBy(mode);
        const c = await h.startCall();
        const pickup = await stop(c, "pickup", undefined, B01.pickup);
        const dropoff = await stop(c, "dropoff", undefined, B01.dropoff);
        const prepared = await c.book(pickup.ref, dropoff.ref);
        const first = await present(c, prepared);
        expect(first.heard.includes(FARE)).toBe(mode === "meter");
        expect(first.heard).not.toMatch(/固定|月結|報價/u);
        // Other fields decide neither the fare nor the cars, and the licences
        // are kept in the order they were typed.
        const { record } = await live.repository.findRuntimeContext(
          "ordinary_taxi",
          "taxi_realtime",
        );
        await offerTaxis({
          displayName: "一般計程車",
          description: "改名",
          defaultProofRequirements: ["photo"],
          allowedLicenseTypes: [...record!.allowedLicenseTypes].reverse(),
        });
        const again = await present(c, prepared);
        expect(again.heard).toBe(first.heard);
        const made = await c.answer(again.proposalRef, again.id, "confirm");
        expect(made.outcome, JSON.stringify(made)).toBe("ok");
        expect((await c.counts()).orders).toBe(1);
        expect(await order(c)).toMatchObject({
          serviceProductCode: "taxi_realtime",
          timingMode: "on_demand",
          fixedPrice: false,
          quotedFare: null,
        });
      },
    );

    /** The policy is valid when the confirmation first checks it, and has ended
     * at the last check before the order. Only the clock moves in between. */
    async function answerAsPolicyEnds(ride: {
      c: Call;
      id: string;
      proposalRef: string;
    }) {
      await allowTaxis(true, new Date(Date.now() + 30_000).toISOString());
      const checks = vi.spyOn(
        live.service,
        "assertRuntimeProfileServiceProductActive",
      );
      const now = Date.now.bind(Date);
      let late = 0;
      const clock = vi
        .spyOn(Date, "now")
        .mockImplementation(() => now() + late);
      afterQualification(async () => {
        late = 31_000;
      });
      try {
        const done = await ride.c.answer(ride.proposalRef, ride.id, "confirm");
        expect(checks.mock.results.map(({ type }) => type)).toEqual([
          "return",
          "throw",
        ]);
        return done;
      } finally {
        clock.mockRestore();
        checks.mockRestore();
      }
    }

    it("does not keep a promise whose policy ends during the answer", async () => {
      const ride = await hearMeter();
      await expectNotSold(ride, await answerAsPolicyEnds(ride));
    });

    /** The price that the summary was right for stays, or the meter replaces
     * it. In both cases the ride is then no longer sold at all. */
    describe.each([
      ["stays", "fixed_fare"],
      ["becomes the meter", "meter"],
    ] as const)(
      "a summary without the fare, and the price %s",
      (_, nextMode) => {
        const SWITCHED_OFF: [string, () => Promise<unknown>][] = [
          ["policy", () => allowTaxis(false)],
          ["product", () => sellTaxis(false)],
        ];
        async function hearSilent() {
          const ride = await prepareSilent("another price");
          return { ...ride, ...(await present(ride.c, ride.prepared)) };
        }

        it.each(SWITCHED_OFF)(
          "is not played without a %s",
          async (_what, end) => {
            const { c, proposalRef, task } =
              await prepareSilent("another price");
            await sellTaxisBy(nextMode);
            await end();
            expect(await c.direct(presentCall(proposalRef))).toMatchObject({
              outcome: "rejected",
              ...NOT_SOLD,
              data: { revalidation_required: true, task_ref: task },
            });
            expect(await confirmations(c)).toBe(0);
            expect(await proposalStatus(proposalRef)).toBe("invalidated");
            await expectUnusable(c, proposalRef);
          },
        );

        it.each(SWITCHED_OFF)(
          "is refused at the answer without a %s",
          async (_what, end) => {
            const ride = await hearSilent();
            await sellTaxisBy(nextMode);
            await end();
            await expectNotSold(
              ride,
              await ride.c.answer(ride.proposalRef, ride.id, "confirm"),
            );
          },
        );

        it.each(SWITCHED_OFF)(
          "is not repeated without a %s",
          async (_what, end) => {
            const { c, id, proposalRef } = await hearSilent();
            await sellTaxisBy(nextMode);
            await end();
            expect(await c.direct(presentCall(proposalRef))).toMatchObject({
              outcome: "rejected",
              ...NOT_SOLD,
            });
            expect(await stateOf(c, id)).toEqual(RETIRED);
            await expectUnusable(c, proposalRef);
          },
        );

        it("is refused when the policy ends during the answer", async () => {
          const ride = await hearSilent();
          await sellTaxisBy(nextMode);
          await expectNotSold(ride, await answerAsPolicyEnds(ride));
        });
      },
    );

    it("keeps the question open when the last check cannot be read", async () => {
      const { c, prepared, proposalRef } = await prepareSilent("another price");
      const { id } = await present(c, prepared);
      afterQualification(async () => {
        unreadable();
      });
      const done = await c
        .answer(proposalRef, id, "confirm")
        .catch((error: Error) => ({ outcome: error.message }));
      expect(done.outcome).not.toBe("ok");
      expect((await c.counts()).orders).toBe(0);
      expect(await stateOf(c, id)).toEqual({
        proposal: "awaiting_confirmation",
        confirmation: "awaiting_answer",
        session: "awaiting_answer",
        slot: id,
      });
      const again = await present(c, prepared);
      const made = await c.answer(proposalRef, again.id, "confirm");
      expect(made.outcome, JSON.stringify(made)).toBe("ok");
      expect((await c.counts()).orders).toBe(1);
    });

    it("leaves the question that is open for another request", async () => {
      const c = await h.startCall();
      const other = await c.tool({
        name: "prepare_customer_case",
        args: {
          mode: "create",
          category: "general_inquiry",
          description: "詢問遺失物",
        },
      });
      const ride = await prepareMeter(c);
      const asked = await present(c, other);
      await sellTaxis(false);
      expect(await c.direct(presentCall(ride.proposalRef))).toMatchObject({
        outcome: "rejected",
        ...NOT_SOLD,
      });
      expect(await proposalStatus(ride.proposalRef)).toBe("invalidated");
      expect(await stateOf(c, asked.id)).toEqual({
        proposal: "awaiting_confirmation",
        confirmation: "readback_playing",
        session: "readback_playing",
        slot: asked.id,
      });
      const filed = await c.answer(asked.proposalRef, asked.id, "confirm");
      expect(filed.outcome, JSON.stringify(filed)).toBe("ok");
    });

    it("keeps the summary of a ride that is already booked", async () => {
      const { c, id, proposalRef } = await hearMeter();
      const made = await c.answer(proposalRef, id, "confirm");
      expect(made.outcome, JSON.stringify(made)).toBe("ok");
      await sellTaxis(false);
      expect(await c.direct(presentCall(proposalRef))).toMatchObject({
        outcome: "rejected",
        error_code: "PROPOSAL_EXPIRED",
        data: {},
      });
      expect(await stateOf(c, id)).toMatchObject({
        proposal: "consumed",
        confirmation: "consumed",
      });
    });

    it("does not take an unreadable catalog for a new price", async () => {
      const { c, proposalRef } = await prepareMeter();
      unreadable();
      expect(await c.present(proposalRef)).toMatchObject({
        outcome: "unavailable",
        error_code: "CAPABILITY_UNAVAILABLE",
        suggested_next_actions: ["present_confirmation", "request_handoff"],
      });
      expect(await confirmations(c)).toBe(0);
      expect(await proposalStatus(proposalRef)).toBe("prepared");

      // The same summary can be played once the catalog is back. A failure
      // while the caller answers leaves the question open.
      const shown = await c.present(proposalRef);
      expect(shown.outcome, JSON.stringify(shown)).toBe("ok");
      const id = String(shown.data.confirmation_id);
      unreadable();
      const done = await c
        .answer(proposalRef, id, "confirm")
        .catch((error: Error) => ({ outcome: error.message }));
      expect(done.outcome).not.toBe("ok");
      expect((await c.counts()).orders).toBe(0);
      expect(await stateOf(c, id)).toEqual({
        proposal: "awaiting_confirmation",
        confirmation: "awaiting_answer",
        session: "awaiting_answer",
        slot: id,
      });
      const again = await c.present(proposalRef);
      expect(again.outcome, JSON.stringify(again)).toBe("ok");
      const made = await c.answer(
        proposalRef,
        String(again.data.confirmation_id),
        "confirm",
      );
      expect(made.outcome, JSON.stringify(made)).toBe("ok");
      expect((await c.counts()).orders).toBe(1);
    });

    /** What the caller asks for next to the stops. It reaches the order and the
     * driver, so the caller must hear it. */
    const NORTH = "請只停在北門，南門施工禁止停車";
    const BAGS = { luggage_count: 2, luggage_size: "standard" } as const;
    const B01_STOPS = `上車地點 ${B01.pickup}，下車地點 ${B01.dropoff}`;
    async function prepareB01(
      over: Partial<Parameters<Call["book"]>[2]> = {},
      clues?: VoiceLocationClues,
    ) {
      const c = await h.startCall();
      const pickup = await stop(c, "pickup", clues, B01.pickup);
      const dropoff = await stop(c, "dropoff", undefined, B01.dropoff);
      return { c, prepared: await c.book(pickup.ref, dropoff.ref, over) };
    }

    it.each([
      [
        "an instruction",
        { passenger_instructions: NORTH },
        `，接送指示：${NORTH}`,
        { notes: NORTH, luggageCount: 0 },
      ],
      ["luggage", BAGS, "，標準行李 2 件", { notes: null, luggageCount: 2 }],
    ] as const)(
      "books a ride with %s that the caller heard",
      async (_, over, said, saved) => {
        const refused = await prepareB01(over);
        const first = await present(refused.c, refused.prepared);
        expect(first.heard).toBe(
          `請確認本次即時叫車：${B01_STOPS}，乘客 1 位${said}${FARE}如果資料正確請告訴我確認。`,
        );
        await refused.c.answer(first.proposalRef, first.id, "reject");
        expect((await refused.c.counts()).orders).toBe(0);

        const { c, prepared } = await prepareB01(over);
        const { heard, proposalRef, id } = await present(c, prepared);
        expect(heard).toBe(first.heard);
        const made = await c.answer(proposalRef, id, "confirm");
        expect(made.outcome, JSON.stringify(made)).toBe("ok");
        expect(await order(c)).toMatchObject({
          ...saved,
          bookingRequirements: {
            luggageCount: saved.luggageCount,
            luggageSize: "standard",
          },
        });
      },
    );

    it("reads an instruction that differs from what was said with the stop", async () => {
      const { c, prepared } = await prepareB01(
        { passenger_instructions: NORTH, ...BAGS },
        { entrance_description: "請在南門等我" },
      );
      const { heard, proposalRef, id } = await present(c, prepared);
      expect(heard).toBe(
        `即時叫車，上車 ${B01.pickup}（乘客描述：請在南門等我），下車 ${B01.dropoff}，乘客 1 位，標準行李 2 件，接送指示：${NORTH}${FARE}請問正確嗎？`,
      );
      const made = await c.answer(proposalRef, id, "confirm");
      expect(made.outcome, JSON.stringify(made)).toBe("ok");
      const saved = await order(c);
      expect(saved.pickup.address).toContain("請在南門等我");
      expect(saved).toMatchObject({
        notes: NORTH,
        bookingRequirements: { luggageCount: 2, luggageSize: "standard" },
      });
    });

    it("stores no order when the instruction does not fit as well", async () => {
      const clues = {
        entrance_description:
          "我在醫院旁邊那家很大的便利商店等你，請到右邊的超商門口接我上車",
      };
      const { c, prepared } = await prepareB01(
        { passenger_instructions: NORTH, ...BAGS },
        clues,
      );
      expect(prepared).toMatchObject({
        outcome: "needs_input",
        data: { reason: "readback_too_long" },
        suggested_next_actions: [
          "prepare_booking",
          "resolve_location",
          "request_handoff",
        ],
      });
      expect(await c.counts()).toEqual({ orders: 0, proposals: 0 });
      expect(await confirmations(c)).toBe(0);

      // Without them the same stop still fits, as it did before.
      const plain = await prepareB01({}, clues);
      const { heard } = await present(plain.c, plain.prepared);
      expect(heard).toContain(clues.entrance_description);
      expect(heard).not.toMatch(/接送指示|行李/u);
    });

    it.each(["confirm", "reject"] as const)(
      "changes the instruction only as the caller heard it (%s)",
      async (decision) => {
        const { c, prepared } = await prepareB01();
        const first = await present(c, prepared);
        const made = await c.answer(first.proposalRef, first.id, "confirm");
        expect(made.outcome, JSON.stringify(made)).toBe("ok");
        const bookingRef = String(made.data.booking_ref);
        const changed = await c.tool({
          name: "prepare_booking_change",
          args: {
            booking_ref: bookingRef,
            changes: { passenger_instructions: NORTH },
          },
        });
        expect(changed.outcome, JSON.stringify(changed)).toBe("ok");
        expect(changed.data.diff_summary).toBe("更新接送指示");
        const { heard, proposalRef, id } = await present(c, changed);
        const code = bookingRef.replace(/[^\da-z]/gi, "").slice(-8);
        expect(heard).toBe(
          `請確認修改訂單 ${code.toUpperCase().split("").join(" ")}：接送指示改為 ${NORTH}。確認後才會送出變更。`,
        );
        const done = await c.answer(proposalRef, id, decision);
        if (decision === "confirm")
          expect(done.outcome, JSON.stringify(done)).toBe("ok");
        expect((await order(c)).notes).toBe(
          decision === "confirm" ? NORTH : null,
        );
      },
    );

    it("stores no order for a description that cannot be read whole", async () => {
      for (const said of [
        "請停中山路口，萬一救護車正在醫院急診室的門口進出，中山路不要停，請繞到醫院後門來接我",
        "請停在醫院的北門，急診室大門是救護車專用的出入口，輪椅乘客只能從北門的無障礙坡道上車",
        "請停在中山路口，大門前有很多救護車正在進出而且經常有車併排，務必停在對面超商門口接我",
        "請停中山路正門，隔壁醫院的正門是救護車專用而且經常有車進出，別停正門擋住救護車的通路",
        "請停中山路北門，隔壁醫院的北門是救護車專用而且經常有救護車進出，別停北門請在中山路等我",
        "請停在醫院北門，對面的急診入口是救護車專用而且每天經常有很多救護車快速進出，不要停在那裡",
      ]) {
        const c = await h.startCall();
        const pickup = await stop(
          c,
          "pickup",
          { entrance_description: said },
          undefined,
          undefined,
          { curbsideStopAllowed: true, requiresEntranceSelection: true },
        );
        const dropoff = await stop(c, "dropoff");
        expect(await c.book(pickup.ref, dropoff.ref)).toMatchObject({
          outcome: "needs_input",
          data: { reason: "readback_too_long" },
        });
        expect(await c.counts()).toEqual({ orders: 0, proposals: 0 });
        expect(await confirmations(c)).toBe(0);
      }
    });

    it("reads a contradiction, and a refusal creates nothing", async () => {
      const c = await h.startCall();
      const pickup = await stop(c, "pickup", {
        entrance_description: `${LOOKS}，在中正路二百號`,
      });
      const dropoff = await stop(c, "dropoff", { entrance_description: LOOKS });
      const { heard, proposalRef, id } = await present(
        c,
        await c.book(pickup.ref, dropoff.ref),
      );
      expect(heard).toContain(PICKUP);
      expect(heard).toContain("在中正路二百號");
      expect(heard).toContain(FARE);
      await c.answer(proposalRef, id, "reject");
      expect((await c.counts()).orders).toBe(0);
    });

    it("changes both stops, the time and the passenger count", async () => {
      const c = await h.startCall();
      const first = {
        pickup: await stop(c, "pickup"),
        dropoff: await stop(c, "dropoff"),
      };
      const booked = await present(
        c,
        await c.book(first.pickup.ref, first.dropoff.ref, {
          timing: {
            mode: "scheduled",
            pickup_at: new Date(Date.now() + 6 * 3_600_000).toISOString(),
            time_zone: "Asia/Taipei",
          },
        }),
      );
      const made = await c.answer(booked.proposalRef, booked.id, "confirm");
      expect(made.outcome, JSON.stringify(made)).toBe("ok");

      const next = {
        pickup: "桃園市中壢區中山路300號",
        dropoff: "桃園市中壢區中山路400號",
      };
      const pickup = await stop(
        c,
        "pickup",
        { landmark: "中山路300號" },
        next.pickup,
      );
      const dropoff = await stop(
        c,
        "dropoff",
        { road_names: ["中山路", "中正路"] },
        next.dropoff,
        pickup.task,
      );
      // Five past the hour. This summary is close to the limit, and a minute of
      // two digits takes longer to say.
      const later = new Date(Date.now() + 8 * 3_600_000);
      later.setUTCMinutes(5, 0, 0);
      const pickupAt = later.toISOString();
      const changed = await c.tool({
        name: "prepare_booking_change",
        args: {
          task_ref: pickup.task,
          booking_ref: String(made.data.booking_ref),
          changes: {
            pickup_location_ref: pickup.ref,
            dropoff_location_ref: dropoff.ref,
            timing: {
              mode: "scheduled",
              pickup_at: pickupAt,
              time_zone: "Asia/Taipei",
            },
            passenger_count: 2,
          },
        },
      });
      expect(changed.outcome, JSON.stringify(changed)).toBe("ok");
      const { heard, proposalRef, id } = await present(c, changed);
      expect(heard).toContain(`${next.pickup}、`);
      expect(heard).toContain(
        `${next.dropoff}（乘客描述：道路：中山路／中正路）`,
      );
      const done = await c.answer(proposalRef, id, "confirm");
      expect(done.outcome, JSON.stringify(done)).toBe("ok");

      const saved = await order(c);
      expect(saved.pickup.address).toBe(
        `${next.pickup}（乘客描述：地標：中山路300號）`,
      );
      expect(saved.dropoff.address).toBe(
        `${next.dropoff}（乘客描述：道路：中山路／中正路）`,
      );
      expect(saved.bookingRequirements.passengerCount).toBe(2);
      expect(heard).toContain("改為 2 位");
      expect(Date.parse(saved.reservationWindowStart)).toBe(
        Date.parse(pickupAt),
      );
      expect(heard).toMatch(heardTime(saved.reservationWindowStart));
    });

    it("keeps a negation whole, then cancels that order by its short code", async () => {
      const c = await h.startCall();
      const words = "不要停在全家門口那邊的中正路";
      const pickup = await stop(c, "pickup", {
        entrance_description: `${LOOKS}，${words}`,
      });
      // Rejects the selected address, with the place first.
      const rejects = "中央路不要停";
      const dropoff = await stop(c, "dropoff", {
        entrance_description: `${LOOKS}，${rejects}`,
      });
      const booked = await present(c, await c.book(pickup.ref, dropoff.ref));
      expect(booked.heard).toContain(`${PICKUP}（乘客描述：${words}）`);
      expect(booked.heard).toContain(`${DROPOFF}（乘客描述：${rejects}）`);
      expect(booked.heard).toContain("其他描述會交給司機。");
      const made = await c.answer(booked.proposalRef, booked.id, "confirm");
      expect(made.outcome, JSON.stringify(made)).toBe("ok");
      const bookingRef = String(made.data.booking_ref);
      expect((await order(c)).pickup.address).toBe(
        `${PICKUP}（乘客描述：${LOOKS}，${words}）`,
      );
      expect((await order(c)).dropoff.address).toBe(
        `${DROPOFF}（乘客描述：${LOOKS}，${rejects}）`,
      );

      const cancel = await c.tool({
        name: "prepare_booking_cancellation",
        args: { booking_ref: bookingRef },
      });
      expect(cancel.outcome, JSON.stringify(cancel)).toBe("ok");
      const { heard, proposalRef, id } = await present(c, cancel);
      const code = bookingRef.replace(/[^\da-z]/gi, "").slice(-8);
      expect(heard).not.toContain(bookingRef);
      expect(heard).toContain(
        `取消訂單 ${code.toUpperCase().split("").join(" ")}：`,
      );
      const done = await c.answer(proposalRef, id, "confirm");
      expect(done.outcome, JSON.stringify(done)).toBe("ok");
      const saved = await order(c);
      expect(saved.orderId).toBe(bookingRef);
      expect(saved.status).toBe("cancelled");
    });

    it("stores nothing for a trip it cannot read, then books the shorter one", async () => {
      const c = await h.startCall();
      const pickup = await stop(c, "pickup", {
        mobility_constraints: [LONG.pickup],
      });
      const dropoff = await stop(c, "dropoff");
      const refused = await c.book(pickup.ref, dropoff.ref);
      expect(refused).toMatchObject({
        outcome: "needs_input",
        data: { reason: "readback_too_long" },
        suggested_next_actions: ["resolve_location", "request_handoff"],
      });
      expect(await c.counts()).toEqual({ orders: 0, proposals: 0 });
      expect(await confirmations(c)).toBe(0);

      const refined = await c.resolve({
        mode: "refine",
        field: "pickup",
        location_task_ref: pickup.row,
        expected_resolution_version: pickup.version,
        description: "上車需要協助",
        clue_updates: [
          { op: "set", field: "mobility_constraints", value: ["不能走樓梯"] },
        ],
      });
      const data = refined.data as {
        task_ref: string;
        resolution_version: number;
        candidates: { candidate_ref: string }[];
      };
      const again = await c.select({
        field: "pickup",
        taskRef: data.task_ref,
        locationTaskRef: pickup.row,
        version: data.resolution_version,
        candidateRefs: data.candidates.map((x) => x.candidate_ref),
      });
      const booked = await c.book(String(again.data.location_ref), dropoff.ref);
      expect(booked.outcome, JSON.stringify(booked)).toBe("ok");
      expect((await present(c, booked)).heard).toContain("不能走樓梯");
    });

    it("never presents a stored summary that cannot be played", async () => {
      const c = await h.startCall();
      const { pickup, dropoff } = trip();
      const booked = await c.book(
        (await stop(c, "pickup", undefined, pickup.place.address)).ref,
        (await stop(c, "dropoff", undefined, dropoff.place.address)).ref,
      );
      const proposalRef = String(booked.data.proposal_ref);
      // As prepared by the previous release.
      await h
        .read()
        .query(
          "UPDATE voice.proposal SET authoritative_readback=$2 WHERE proposal_ref=$1",
          [proposalRef, `請確認：${LONG.pickup}${LONG.dropoff}`],
        );
      expect(await c.present(proposalRef)).toMatchObject({
        outcome: "rejected",
        error_code: "CAPABILITY_UNAVAILABLE",
        suggested_next_actions: ["request_handoff"],
      });
      expect(await confirmations(c)).toBe(0);
      expect(await c.counts()).toEqual({ orders: 0, proposals: 1 });
    });
  },
);
