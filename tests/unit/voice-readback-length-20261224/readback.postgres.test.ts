/**
 * VOICE-READBACK-LENGTH-20261224, real PostgreSQL: what is read back, what is
 * stored with the confirmation and what the order contains are the same trip.
 * See ../voice-location-select-missed-20261223/postgres-call.ts for what is
 * real. Only the geocoding provider, the model and the audio are synthetic.
 *
 * Skipped without UV_BOOKING_TEST_DATABASE_URL. A skip is not evidence.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { VoiceLocationClues } from "@drts/contracts";
import { ServiceProductService } from "../../../apps/api/src/modules/service-product/service-product.service";
import type { ServiceProductRecord } from "../../../apps/api/src/modules/service-product/service-product.types";
import {
  estimateReadbackMs,
  MAX_READBACK_MS,
} from "../../../apps/api/src/modules/voice-booking/voice-confirmation.service";
import {
  connectionString,
  createCallHarness,
} from "../voice-location-select-missed-20261223/postgres-call";
import { DROPOFF, LONG, PICKUP, place, trip, type Field } from "./fixture";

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
    beforeAll(() => h.open(), 60_000);
    afterAll(() => h.close(), 60_000);
    type Call = Awaited<ReturnType<typeof h.startCall>>;

    async function stop(
      c: Call,
      field: Field,
      clues?: VoiceLocationClues,
      address = field === "pickup" ? PICKUP : DROPOFF,
      taskRef?: string,
    ) {
      c.geo.answers[field] = [place(field === "pickup" ? "P" : "D", address)];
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

    /** The catalog as another instance changes it, until `restore`. */
    function sellTaxisBy(change: Partial<ServiceProductRecord>) {
      const read =
        ServiceProductService.prototype.getRuntimeServiceProductByType;
      const spy = vi
        .spyOn(
          ServiceProductService.prototype,
          "getRuntimeServiceProductByType",
        )
        .mockImplementation(function (this: ServiceProductService, type) {
          const product = read.call(this, type);
          return product && type === "taxi_realtime"
            ? { ...product, ...change }
            : product;
        });
      return () => spy.mockRestore();
    }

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

    it("refuses that ride once it is no longer charged by the meter", async () => {
      const c = await h.startCall();
      const stops = {
        pickup: await stop(c, "pickup"),
        dropoff: await stop(c, "dropoff"),
      };
      const prepared = await c.book(stops.pickup.ref, stops.dropoff.ref);
      const task = String(prepared.data.task_ref);
      const first = await present(c, prepared);
      expect(first.heard).toContain(FARE);
      const restore = sellTaxisBy({ defaultBillingMode: "fixed_fare" });
      try {
        const done = await c.answer(first.proposalRef, first.id, "confirm");
        expect(done).toMatchObject({
          outcome: "rejected",
          error_code: "PROPOSAL_EXPIRED",
          suggested_next_actions: ["prepare_booking"],
          data: { revalidation_required: true, task_ref: task },
        });
        expect((await c.counts()).orders).toBe(0);

        // The same call hears a summary without that promise, and only an
        // answer to the new summary books the ride.
        const again = await present(
          c,
          await c.book(stops.pickup.ref, stops.dropoff.ref, {
            task_ref: task,
          }),
        );
        expect(again.proposalRef).not.toBe(first.proposalRef);
        expect(again.heard).toContain(PICKUP);
        expect(again.heard).toContain(DROPOFF);
        expect(again.heard).not.toMatch(/費率|跳表|計費/u);
        const { rows } = await h.read().query(
          `SELECT p.status, c.state
             FROM voice.confirmation c JOIN voice.proposal p USING (proposal_id)
            WHERE c.confirmation_id = $1`,
          [first.id],
        );
        expect(rows).toEqual([{ status: "invalidated", state: "invalidated" }]);
        expect((await c.counts()).orders).toBe(0);
        const made = await c.answer(again.proposalRef, again.id, "confirm");
        expect(made.outcome, JSON.stringify(made)).toBe("ok");
        expect((await c.counts()).orders).toBe(1);
      } finally {
        restore();
      }
    });

    it("reads a contradiction, and a refusal creates nothing", async () => {
      const c = await h.startCall();
      const pickup = await stop(c, "pickup", {
        entrance_description: `${LONG.pickup}，在中正路二百號`,
      });
      const dropoff = await stop(c, "dropoff", { landmark: LONG.dropoff });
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
        entrance_description: `${LONG.pickup}，${words}`,
      });
      // Rejects the selected address, with the place first.
      const rejects = "中央路不要停";
      const dropoff = await stop(c, "dropoff", {
        entrance_description: `${LONG.dropoff}，${rejects}`,
      });
      const booked = await present(c, await c.book(pickup.ref, dropoff.ref));
      expect(booked.heard).toContain(`${PICKUP}（乘客描述：${words}）`);
      expect(booked.heard).toContain(`${DROPOFF}（乘客描述：${rejects}）`);
      expect(booked.heard).toContain("其他描述會交給司機。");
      const made = await c.answer(booked.proposalRef, booked.id, "confirm");
      expect(made.outcome, JSON.stringify(made)).toBe("ok");
      const bookingRef = String(made.data.booking_ref);
      expect((await order(c)).pickup.address).toBe(
        `${PICKUP}（乘客描述：${LONG.pickup}，${words}）`,
      );
      expect((await order(c)).dropoff.address).toBe(
        `${DROPOFF}（乘客描述：${LONG.dropoff}，${rejects}）`,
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
