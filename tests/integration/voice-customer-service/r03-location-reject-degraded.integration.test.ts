/**
 * VOICE-LOCATION-REJECT-DEGRADED-20261223, real PostgreSQL.
 *
 * The caller turns a place down while the geocoding provider is unhealthy,
 * answers degraded, fails, or is still working when the gateway ends the turn.
 * The rejection has to survive, so that an old reference cannot book the
 * place. Runs the call harness of VOICE-LOCATION-SELECT-MISSED-20261223: see
 * its postgres-call.ts for what is real. Only the provider is synthetic here.
 *
 * Skipped without UV_BOOKING_TEST_DATABASE_URL. A skip is not evidence. The
 * r03 gate in ci-integ.yml runs this file and fails on any skip.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { VoiceToolExecutionResult } from "@drts/contracts";
import {
  connectionString,
  createCallHarness,
  place,
  SyntheticGeo,
} from "../../unit/voice-location-select-missed-20261223/postgres-call";

type Outage = "unhealthy" | "degraded" | "throws" | "timeout";
type Step = {
  status: string;
  fill?: string[];
  next_call: { args: Record<string, unknown> };
};
const pickupStep = (result: VoiceToolExecutionResult) =>
  (result.data.locations as Record<string, Step>).pickup!;

/** A provider that can fail the next searches in each of the four ways. */
class FailingGeo extends SyntheticGeo {
  outage: Outage | undefined;
  searching = Promise.resolve();
  answerLate = () => {};

  constructor() {
    super();
    const service = this.service as unknown as {
      health: () => unknown;
      search: (query: { q: string }) => Promise<unknown>;
    };
    const { health, search } = service;
    service.health = () =>
      this.outage === "unhealthy"
        ? { status: "degraded", failClosed: true, mode: "external" }
        : health();
    service.search = async (query) => {
      if (this.outage === "degraded") return { degraded: true, candidates: [] };
      if (this.outage === "throws") throw new Error("synthetic outage");
      if (this.outage === "timeout") await this.hang();
      return search(query);
    };
  }

  private started = () => {};
  private hang() {
    this.started();
    return new Promise<void>((resolve) => {
      this.answerLate = resolve;
    });
  }
  /** Resolves once a search hangs. */
  untilSearching() {
    return new Promise<void>((resolve) => {
      this.started = resolve;
    });
  }
}

describe.skipIf(!connectionString)(
  "a place turned down while geo is down (PostgreSQL)",
  () => {
    const h = createCallHarness();
    beforeAll(() => h.open(), 60_000);
    afterAll(() => h.close(), 60_000);

    async function startCall() {
      const geo = new FailingGeo();
      const c = await h.startCall(geo);
      type Found = Awaited<ReturnType<typeof c.search>>;

      const refineArgs = (
        found: Found,
        over: Record<string, unknown> = {},
      ) => ({
        mode: "refine" as const,
        field: found.field,
        location_task_ref: found.locationTaskRef,
        expected_resolution_version: found.version,
        description: found.field === "pickup" ? "上車不是那裡" : "下車不是那裡",
        clue_updates: [],
        reject_candidate_refs: [found.candidateRefs[0]!],
        ...over,
      });
      /** A turn the gateway ended has no result for the worker to record. */
      const reject = (found: Found) =>
        c.direct({ name: "resolve_location", args: refineArgs(found) });
      async function rejectDuring(outage: Outage, found: Found) {
        geo.outage = outage;
        if (outage !== "timeout") {
          const answer = await c.resolve(refineArgs(found));
          geo.outage = undefined;
          expect(answer, JSON.stringify(answer)).toMatchObject({
            outcome: "unavailable",
            data: {
              location_task_ref: found.locationTaskRef,
              resolution_version: found.version + 1,
            },
          });
          expect(answer.error_code).toBeUndefined();
          return;
        }
        const usual = c.turn.ms;
        c.turn.ms = 2_000;
        await expect(reject(found)).rejects.toThrow("voice_aborted");
        c.turn.ms = usual;
        geo.outage = undefined;
        const before = await rows();
        geo.answerLate();
        await new Promise((resolve) => setTimeout(resolve, 200));
        // The provider's late answer is not written.
        expect(await rows()).toEqual(before);
      }

      const rows = async () =>
        (
          await h.read().query(
            `SELECT location_task_ref, field, resolution_version,
                    resolution_state, candidates, rejected_candidate_refs,
                    selected_candidate_ref, location_ref, operational_status
               FROM voice.location_task WHERE voice_session_id=$1
              ORDER BY created_at, location_task_ref`,
            [c.sid],
          )
        ).rows as {
          location_task_ref: string;
          resolution_version: number;
          rejected_candidate_refs: string[];
          selected_candidate_ref: string | null;
          location_ref: string | null;
        }[];
      const rowOf = async (found: Found) =>
        (await rows()).find(
          (row) => row.location_task_ref === found.locationTaskRef,
        )!;
      const book = (pickup: string, dropoff: string) =>
        c.direct({
          name: "prepare_booking",
          args: {
            pickup_location_ref: pickup,
            dropoff_location_ref: dropoff,
            timing: { mode: "on_demand" },
            passenger_count: 1,
          },
        });
      /** Nothing was selected or proposed, and geo was not asked. */
      async function refused(pickup: string, dropoff: string, proposals = 0) {
        const before = await rows();
        const resolved = geo.resolved.length;
        const result = await book(pickup, dropoff);
        expect(result.outcome, JSON.stringify(result)).toBe("rejected");
        expect(await rows()).toEqual(before);
        expect(geo.resolved).toHaveLength(resolved);
        expect(await c.counts()).toEqual({ orders: 0, proposals });
        return result;
      }
      const select = (found: Found, version = found.version) =>
        c.direct({
          name: "resolve_location",
          args: {
            mode: "select",
            field: found.field,
            location_task_ref: found.locationTaskRef,
            expected_resolution_version: version,
            candidate_ref: found.candidateRefs[0]!,
          },
        });
      const pickup = await c.search("pickup");
      const dropoff = await c.search("dropoff");
      return {
        ...c,
        geo,
        pickup,
        dropoff,
        refineArgs,
        reject,
        rejectDuring,
        rows,
        rowOf,
        book,
        refused,
        select,
      };
    }

    describe.each<Outage>(["unhealthy", "degraded", "throws", "timeout"])(
      "%s",
      (outage) => {
        it("is not booked through any old reference", async () => {
          const c = await startCall();
          await c.rejectDuring(outage, c.pickup);
          expect(await c.rowOf(c.pickup)).toMatchObject({
            resolution_version: 2,
            resolution_state: "collecting_clues",
            rejected_candidate_refs: expect.arrayContaining([
              c.pickup.candidateRefs[0],
              "place:stable-P1",
            ]),
            selected_candidate_ref: null,
            location_ref: null,
          });
          for (const ref of [
            c.pickup.candidateRefs[0]!,
            c.pickup.locationTaskRef,
            c.pickup.taskRef,
          ]) {
            const result = await c.refused(ref, c.dropoff.candidateRefs[0]!);
            expect(pickupStep(result)).toMatchObject({
              status: "details_required",
              next_call: {
                args: { mode: "refine", expected_resolution_version: 2 },
              },
            });
          }
        });

        it.each([
          ["a new search", false],
          ["a new search on the same task", true],
        ])("is not booked when %s finds it again", async (_label, sameTask) => {
          const c = await startCall();
          await c.rejectDuring(outage, c.pickup);
          const args = {
            mode: "search",
            field: "pickup",
            description: "上車地點",
            ...(sameTask ? { task_ref: c.pickup.taskRef } : {}),
          };
          const again = await c.direct({ name: "resolve_location", args });
          const [candidate] = again.data.candidates as {
            candidate_ref: string;
          }[];
          const result = await c.refused(
            candidate!.candidate_ref,
            c.dropoff.candidateRefs[0]!,
          );
          expect(pickupStep(result)).toMatchObject({
            status: "caller_confirmation_required",
            fill: ["candidate_ref"],
          });
        });

        it("stays out of the results once geo is back, and the caller can book another place", async () => {
          const c = await startCall();
          await c.rejectDuring(outage, c.pickup);
          c.geo.answers.pickup = [
            place("P1"),
            place("P2", { lat: 25.061, lng: 121.521 }),
          ];
          const refined = await c.direct({
            name: "resolve_location",
            args: c.refineArgs(c.pickup, {
              expected_resolution_version: 2,
              description: "上車在診所",
              clue_updates: [{ op: "set", field: "landmark", value: "診所" }],
              reject_candidate_refs: undefined,
            }),
          });
          const found = refined.data.candidates as {
            candidate_ref: string;
            label: string;
          }[];
          expect(found.map((x) => x.label)).toEqual(["測試地點P2"]);
          const booked = await c.book(
            found[0]!.candidate_ref,
            c.dropoff.candidateRefs[0]!,
          );
          expect(booked.outcome, JSON.stringify(booked)).toBe("ok");
          expect(booked.data.authoritative_readback).toContain(
            "上車地點 測試市測試路P2號",
          );
          expect(await c.counts()).toEqual({ orders: 0, proposals: 1 });
        });

        it("can still be chosen by an explicit select", async () => {
          const c = await startCall();
          await c.rejectDuring(outage, c.pickup);
          // Sent before the rejection was known, so it does not undo it.
          expect(await c.select(c.pickup)).toMatchObject({
            outcome: "rejected",
            error_code: "ORDER_VERSION_CHANGED",
          });
          await c.refused(
            c.pickup.candidateRefs[0]!,
            c.dropoff.candidateRefs[0]!,
          );
          const chosen = await c.select(c.pickup, 2);
          expect(chosen.outcome, JSON.stringify(chosen)).toBe("ok");
          const { rejected_candidate_refs } = await c.rowOf(c.pickup);
          expect(rejected_candidate_refs).toEqual(["turned_down:stable-P1"]);
          const booked = await c.book(
            String(chosen.data.location_ref),
            c.dropoff.candidateRefs[0]!,
          );
          expect(booked.outcome, JSON.stringify(booked)).toBe("ok");
          expect(await c.counts()).toEqual({ orders: 0, proposals: 1 });
        });

        it("can still be the dropoff", async () => {
          const c = await startCall();
          await c.rejectDuring(outage, c.pickup);
          c.geo.answers.pickup = [place("P2", { lat: 25.061, lng: 121.521 })];
          c.geo.answers.dropoff = [place("P1")];
          const refs: string[] = [];
          for (const [field, description] of [
            ["pickup", "上車地點"],
            ["dropoff", "下車地點"],
          ]) {
            const { data } = await c.direct({
              name: "resolve_location",
              args: { mode: "search", field, description },
            });
            refs.push(
              (data.candidates as { candidate_ref: string }[])[0]!
                .candidate_ref,
            );
          }
          const booked = await c.book(refs[0]!, refs[1]!);
          expect(booked.outcome, JSON.stringify(booked)).toBe("ok");
          expect(booked.data.authoritative_readback).toContain(
            "上車地點 測試市測試路P2號，下車地點 測試市測試路P1號",
          );
        });

        it("retires the proposal that already used it", async () => {
          const c = await startCall();
          const task = { task_ref: c.pickup.taskRef };
          const booked = await c.direct({
            name: "prepare_booking",
            args: {
              pickup_location_ref: c.pickup.candidateRefs[0]!,
              dropoff_location_ref: c.dropoff.candidateRefs[0]!,
              timing: { mode: "on_demand" },
              passenger_count: 1,
              ...task,
            },
          });
          expect(booked.outcome, JSON.stringify(booked)).toBe("ok");
          const selected = await c.rowOf(c.pickup);
          expect(selected.resolution_version).toBe(2);
          const outageAnswer = c.geo;
          outageAnswer.outage = outage;
          const usual = c.turn.ms;
          if (outage === "timeout") c.turn.ms = 2_000;
          await c
            .direct({
              name: "resolve_location",
              args: c.refineArgs(c.pickup, { expected_resolution_version: 2 }),
            })
            .catch(() => undefined);
          c.turn.ms = usual;
          outageAnswer.outage = undefined;
          outageAnswer.answerLate();
          expect(await c.rowOf(c.pickup)).toMatchObject({
            resolution_version: 3,
            selected_candidate_ref: null,
            location_ref: null,
          });
          const proposal = await h
            .read()
            .query(
              "SELECT status FROM voice.proposal WHERE voice_session_id=$1",
              [c.sid],
            );
          expect(proposal.rows).toEqual([{ status: "invalidated" }]);
          expect(
            await c.direct({
              name: "present_confirmation",
              args: { proposal_ref: String(booked.data.proposal_ref) },
            }),
          ).toMatchObject({ outcome: "rejected" });
          await c.refused(
            selected.location_ref!,
            c.dropoff.candidateRefs[0]!,
            1,
          );
        });
      },
    );

    it("advances the version once when geo answers", async () => {
      const c = await startCall();
      c.geo.answers.pickup = [
        place("P1"),
        place("P2", { lat: 25.061, lng: 121.521 }),
      ];
      const refined = await c.resolve(c.refineArgs(c.pickup));
      expect(refined).toMatchObject({
        outcome: "needs_input",
        data: { resolution_version: 2, candidates: [{ label: "測試地點P2" }] },
      });
      expect((await c.rowOf(c.pickup)).resolution_version).toBe(2);
    });

    it("lets one of two rejections sent at once through, and keeps it", async () => {
      const c = await startCall();
      const results = await Promise.all([
        c.reject(c.pickup),
        c.reject(c.pickup),
      ]);
      expect(results.map((r) => r.outcome).sort()).toEqual([
        "needs_input",
        "rejected",
      ]);
      expect(await c.rowOf(c.pickup)).toMatchObject({
        resolution_version: 2,
        rejected_candidate_refs: expect.arrayContaining(["place:stable-P1"]),
      });
      await c.refused(c.pickup.candidateRefs[0]!, c.dropoff.candidateRefs[0]!);
    });

    it("leaves a select made during the search alone", async () => {
      const c = await startCall();
      c.geo.outage = "timeout";
      const searching = c.geo.untilSearching();
      const rejecting = c.reject(c.pickup);
      await searching;
      c.geo.outage = undefined;
      const chosen = await c.select(c.pickup, 2);
      expect(chosen.outcome, JSON.stringify(chosen)).toBe("ok");
      const before = await c.rows();
      c.geo.answerLate();
      expect(await rejecting).toMatchObject({
        outcome: "rejected",
        error_code: "ORDER_VERSION_CHANGED",
      });
      expect(await c.rows()).toEqual(before);
    });

    it("never chooses for the caller a place turned down in the meantime", async () => {
      const c = await startCall();
      const newer = await c.search("pickup");
      let turnedDown = false;
      c.geo.duringResolve = async (placeId) => {
        if (placeId !== "stable-P1" || turnedDown) return;
        turnedDown = true;
        c.geo.outage = "degraded";
        await c.reject(c.pickup);
        c.geo.outage = undefined;
      };
      const result = await c.book(
        newer.candidateRefs[0]!,
        c.dropoff.candidateRefs[0]!,
      );
      expect(turnedDown).toBe(true);
      expect(result.outcome, JSON.stringify(result)).toBe("rejected");
      expect(await c.rowOf(newer)).toMatchObject({
        selected_candidate_ref: null,
        location_ref: null,
      });
      expect(await c.counts()).toEqual({ orders: 0, proposals: 0 });
    });
  },
);
