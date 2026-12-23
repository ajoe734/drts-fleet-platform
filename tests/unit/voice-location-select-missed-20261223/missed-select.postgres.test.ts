/**
 * VOICE-LOCATION-SELECT-MISSED-20261223, real PostgreSQL.
 *
 * Replays the tool sequence of simulated call B01 in GitHub run 51408490862
 * (search pickup, search dropoff, prepare_booking without any select) and the
 * repeated selects of B01-reject from the same run. See postgres-call.ts for
 * what is real and what is synthetic.
 *
 * Skipped without UV_BOOKING_TEST_DATABASE_URL. A skip is not evidence.
 */
import { setTimeout as delay } from "node:timers/promises";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  voiceAgentToolCallSchema,
  type VoiceToolExecutionResult,
} from "@drts/contracts";
import {
  connectionString,
  createCallHarness,
  IN_AREA,
  OUT_OF_AREA,
  place,
  SyntheticGeo,
} from "./postgres-call";

type Step = {
  status: string;
  location_ref?: string;
  fill?: string[];
  next_call: { name: "resolve_location"; args: Record<string, unknown> };
  [key: string]: unknown;
};

const stepFor = (
  result: VoiceToolExecutionResult,
  field: "pickup" | "dropoff",
) => (result.data.locations as Record<string, Step>)[field]!;

describe.skipIf(!connectionString)(
  "a booking whose model skipped mode=select (PostgreSQL)",
  () => {
    const h = createCallHarness();
    beforeAll(() => h.open(), 60_000);
    afterAll(() => h.close(), 60_000);
    type Call = Awaited<ReturnType<typeof h.startCall>>;

    const searchBoth = async (c: Call) => ({
      pickup: await c.search("pickup"),
      dropoff: await c.search("dropoff"),
    });

    /** Nothing was selected, proposed or ordered, and geo was not asked. */
    async function refused(
      c: Call,
      act: () => Promise<VoiceToolExecutionResult>,
    ) {
      const before = await c.locationRows();
      const resolved = c.geo.resolved.length;
      const result = await act();
      expect(result.outcome, JSON.stringify(result)).toBe("rejected");
      expect(await c.locationRows()).toEqual(before);
      expect(c.geo.resolved).toHaveLength(resolved);
      expect(await c.counts()).toEqual({ orders: 0, proposals: 0 });
      return result;
    }

    describe("continues the call", () => {
      it.each([
        ["candidate_ref", (s) => s.candidateRefs[0]!],
        ["location_task_ref", (s) => s.locationTaskRef],
        ["task_ref", (s) => s.taskRef],
      ] as [string, (s: Awaited<ReturnType<Call["search"]>>) => string][])(
        "replays B01 with each stop's %s and books only after the caller confirms both full addresses",
        async (_label, ref) => {
          const c = await h.startCall();
          const { pickup, dropoff } = await searchBoth(c);
          const booked = await c.book(ref(pickup), ref(dropoff));
          expect(booked.outcome, JSON.stringify(booked)).toBe("ok");
          expect(booked.suggested_next_actions).toEqual([
            "present_confirmation",
          ]);
          const rows = await c.locationRows();
          expect(rows).toEqual([
            expect.objectContaining({
              field: "pickup",
              resolution_version: 2,
              resolution_state: "operationally_validated",
              selected_candidate_ref: pickup.candidateRefs[0],
              operational_status: "eligible",
            }),
            expect.objectContaining({
              field: "dropoff",
              resolution_version: 2,
              resolution_state: "operationally_validated",
              selected_candidate_ref: dropoff.candidateRefs[0],
              operational_status: "eligible",
            }),
          ]);
          expect(booked.data.selected_locations).toEqual(
            rows.map((row) => ({
              field: row.field,
              location_task_ref: row.location_task_ref,
              resolution_version: 2,
              location_ref: row.location_ref,
              expires_at: expect.any(String),
            })),
          );
          expect(await c.counts()).toEqual({ orders: 0, proposals: 1 });

          const proposalRef = String(booked.data.proposal_ref);
          const shown = await c.present(proposalRef);
          expect(shown.outcome, JSON.stringify(shown)).toBe("ok");
          expect(shown.data.authoritative_readback).toContain(
            "上車地點 測試市測試路P1號，下車地點 測試市測試路D1號",
          );
          expect((await c.counts()).orders).toBe(0);

          const done = await c.answer(
            proposalRef,
            String(shown.data.confirmation_id),
            "confirm",
          );
          expect(done.outcome, JSON.stringify(done)).toBe("ok");
          expect((await c.counts()).orders).toBe(1);
        },
      );

      it("creates no order when the caller rejects the readback", async () => {
        const c = await h.startCall();
        const { pickup, dropoff } = await searchBoth(c);
        const booked = await c.book(
          pickup.candidateRefs[0]!,
          dropoff.candidateRefs[0]!,
        );
        const proposalRef = String(booked.data.proposal_ref);
        const shown = await c.present(proposalRef);
        await c.answer(
          proposalRef,
          String(shown.data.confirmation_id),
          "reject",
        );
        expect((await c.counts()).orders).toBe(0);
      });

      it("stores the same location an explicit select stores", async () => {
        const stored = async (explicit: boolean) => {
          const c = await h.startCall();
          const { pickup, dropoff } = await searchBoth(c);
          if (explicit) {
            await c.select(pickup);
            await c.select(dropoff);
          } else
            await c.book(pickup.candidateRefs[0]!, dropoff.candidateRefs[0]!);
          const { rows } = await h.read().query(
            `SELECT field, resolution_version, resolution_state, operational_status,
                    location_kind, rejected_candidate_refs,
                    resolved_location - 'locationRef' - 'validUntil' - 'resolutionVersion' AS location,
                    pickup_plan - 'verifiedAt' AS plan
               FROM voice.location_task WHERE voice_session_id=$1 ORDER BY field`,
            [c.sid],
          );
          return rows;
        };
        expect(await stored(false)).toEqual(await stored(true));
      });

      it("selects only the stop that is still missing", async () => {
        const c = await h.startCall();
        const { pickup, dropoff } = await searchBoth(c);
        const chosen = await c.select(pickup);
        const booked = await c.book(
          String(chosen.data.location_ref),
          dropoff.candidateRefs[0]!,
        );
        expect(booked.outcome, JSON.stringify(booked)).toBe("ok");
        expect(booked.data.selected_locations).toHaveLength(1);
        const [row] = await c.locationRows();
        expect(row).toMatchObject({
          resolution_version: 2,
          location_ref: chosen.data.location_ref,
        });
      });

      it("reuses an explicit selection when the model then sends the search result", async () => {
        const c = await h.startCall();
        const { pickup, dropoff } = await searchBoth(c);
        await c.select(pickup);
        await c.select(dropoff);
        const before = await c.locationRows();
        const booked = await c.book(
          pickup.candidateRefs[0]!,
          dropoff.locationTaskRef,
        );
        expect(booked.outcome, JSON.stringify(booked)).toBe("ok");
        expect(booked.data).not.toHaveProperty("selected_locations");
        expect(await c.locationRows()).toEqual(before);
        expect(c.geo.resolved).toHaveLength(2);
      });

      it("counts a turned-down place only for the same call and the same stop", async () => {
        const c = await h.startCall();
        const pickup = await c.search("pickup");
        c.geo.answers.pickup = [
          place("P1"),
          place("P2", { lat: 25.061, lng: 121.521 }),
        ];
        const refined = await c.resolve({
          mode: "refine",
          field: "pickup",
          location_task_ref: pickup.locationTaskRef,
          expected_resolution_version: 1,
          description: "上車不是那裡",
          clue_updates: [],
          reject_candidate_refs: [pickup.candidateRefs[0]!],
        });
        const [left, ...others] = refined.data.candidates as {
          candidate_ref: string;
        }[];
        expect(others).toEqual([]);
        c.geo.answers.dropoff = [place("P1")];
        const dropoff = await c.search("dropoff");
        const booked = await c.book(
          left!.candidate_ref,
          dropoff.candidateRefs[0]!,
        );
        expect(booked.outcome, JSON.stringify(booked)).toBe("ok");
        expect(booked.data.selected_locations).toHaveLength(2);
        expect(booked.data.authoritative_readback).toContain(
          "上車地點 測試市測試路P2號，下車地點 測試市測試路P1號",
        );

        const other = await h.startCall();
        const stops = await searchBoth(other);
        const theirs = await other.book(
          stops.pickup.candidateRefs[0]!,
          stops.dropoff.candidateRefs[0]!,
        );
        expect(theirs.outcome, JSON.stringify(theirs)).toBe("ok");
        expect(theirs.data.authoritative_readback).toContain(
          "上車地點 測試市測試路P1號",
        );
      });

      it("books within the 8 s turn when the provider takes 4.5 s for each stop", async () => {
        const c = await h.startCall();
        const { pickup, dropoff } = await searchBoth(c);
        c.turn.ms = 8_000;
        c.geo.duringResolve = () => delay(4_500);
        const booked = await c.book(
          pickup.candidateRefs[0]!,
          dropoff.candidateRefs[0]!,
        );
        expect(booked.outcome, JSON.stringify(booked)).toBe("ok");
        expect(booked.data.selected_locations).toHaveLength(2);
        expect(await c.counts()).toEqual({ orders: 0, proposals: 1 });
      }, 20_000);

      it("answers with the next step when the provider would outlast the turn", async () => {
        const c = await h.startCall();
        const { pickup, dropoff } = await searchBoth(c);
        c.turn.ms = 8_000;
        const late = delay(7_500);
        c.geo.duringResolve = (placeId) =>
          placeId === "stable-D1" ? late : Promise.resolve();
        const result = await c.book(
          pickup.candidateRefs[0]!,
          dropoff.candidateRefs[0]!,
        );
        expect(result).toMatchObject({
          outcome: "rejected",
          error_code: "LOCATION_AMBIGUOUS",
        });
        const rows = await c.locationRows();
        expect(rows).toMatchObject([
          { resolution_version: 2, operational_status: "eligible" },
          { resolution_version: 1, location_ref: null },
        ]);
        expect(stepFor(result, "pickup")).toMatchObject({
          status: "already_selected",
          location_ref: rows[0]!.location_ref,
        });
        expect(stepFor(result, "dropoff").status).toBe("select_required");
        expect(await c.counts()).toEqual({ orders: 0, proposals: 0 });

        // The late answer changes nothing, so the next step still applies.
        await late;
        await delay(300);
        expect(await c.locationRows()).toEqual(rows);
        c.geo.duringResolve = undefined;
        const chosen = await c.tool(stepFor(result, "dropoff").next_call);
        expect(chosen.outcome, JSON.stringify(chosen)).toBe("ok");
        const booked = await c.book(
          String(rows[0]!.location_ref),
          String(chosen.data.location_ref),
        );
        expect(booked.outcome, JSON.stringify(booked)).toBe("ok");
      }, 20_000);

      it("keeps a correction before confirmation on the same booking", async () => {
        const c = await h.startCall();
        const { pickup, dropoff } = await searchBoth(c);
        const first = await c.book(
          pickup.candidateRefs[0]!,
          dropoff.candidateRefs[0]!,
        );
        const [selected] = first.data.selected_locations as [
          { location_task_ref: string; resolution_version: number },
        ];
        c.geo.answers.pickup = [place("P2", { lat: 25.061, lng: 121.521 })];
        const refined = await c.resolve({
          mode: "refine",
          field: "pickup",
          location_task_ref: selected.location_task_ref,
          expected_resolution_version: selected.resolution_version,
          description: "上車改到另一個地點",
          clue_updates: [{ op: "set", field: "landmark", value: "診所" }],
        });
        expect(refined.outcome, JSON.stringify(refined)).toBe("needs_input");

        // The first readback names a pickup the caller has just replaced.
        const stale = await c.present(String(first.data.proposal_ref));
        expect(stale).toMatchObject({
          outcome: "rejected",
          error_code: "PROPOSAL_EXPIRED",
          suggested_next_actions: ["prepare_booking"],
          data: { task_ref: first.data.task_ref },
        });

        const [candidate] = refined.data.candidates as [
          { candidate_ref: string },
        ];
        const second = await c.book(
          candidate.candidate_ref,
          dropoff.candidateRefs[0]!,
          { task_ref: String(first.data.task_ref) },
        );
        expect(second.outcome, JSON.stringify(second)).toBe("ok");
        expect(second.data.task_ref).toBe(first.data.task_ref);
        const shown = await c.present(String(second.data.proposal_ref));
        expect(shown.data.authoritative_readback).toContain("測試路P2號");
        const done = await c.answer(
          String(second.data.proposal_ref),
          String(shown.data.confirmation_id),
          "confirm",
        );
        expect(done.outcome, JSON.stringify(done)).toBe("ok");
        expect((await c.counts()).orders).toBe(1);
      });
    });

    describe("never selects on its own", () => {
      it("with no candidate", async () => {
        const c = await h.startCall();
        c.geo.answers.pickup = [];
        const { pickup, dropoff } = await searchBoth(c);
        const result = await refused(c, () =>
          c.book(pickup.locationTaskRef, dropoff.candidateRefs[0]!),
        );
        expect(stepFor(result, "pickup")).toEqual({
          status: "search_required",
          next_call: {
            name: "resolve_location",
            args: { field: "pickup", mode: "search" },
          },
          fill: ["description"],
        });
        // The other stop was selectable. It waits until both are settled.
        expect(stepFor(result, "dropoff").status).toBe("select_required");
      });

      it.each(["location_task_ref", "candidate_ref"] as const)(
        "with several candidates (%s)",
        async (kind) => {
          const c = await h.startCall();
          c.geo.answers.pickup = [place("P1"), place("P2")];
          const { pickup, dropoff } = await searchBoth(c);
          const result = await refused(c, () =>
            c.book(
              kind === "candidate_ref"
                ? pickup.candidateRefs[1]!
                : pickup.locationTaskRef,
              dropoff.candidateRefs[0]!,
            ),
          );
          const step = stepFor(result, "pickup");
          if (kind === "candidate_ref")
            expect(step).toMatchObject({
              status: "select_required",
              next_call: { args: { candidate_ref: pickup.candidateRefs[1] } },
            });
          else
            expect(step).toMatchObject({
              status: "candidate_choice_required",
              fill: ["candidate_ref"],
              candidates: pickup.candidateRefs.map((candidate_ref) => ({
                candidate_ref,
              })),
            });
        },
      );

      it("a candidate the caller turned down", async () => {
        const c = await h.startCall();
        const { pickup, dropoff } = await searchBoth(c);
        const refined = await c.resolve({
          mode: "refine",
          field: "pickup",
          location_task_ref: pickup.locationTaskRef,
          expected_resolution_version: 1,
          description: "上車不是那裡",
          clue_updates: [],
          reject_candidate_refs: [pickup.candidateRefs[0]!],
        });
        expect(refined.data.candidates).toEqual([]);
        const result = await refused(c, () =>
          c.book(pickup.candidateRefs[0]!, dropoff.candidateRefs[0]!),
        );
        // A new search could find the same place. This list leaves it out.
        expect(stepFor(result, "pickup")).toMatchObject({
          status: "details_required",
          next_call: {
            args: {
              mode: "refine",
              location_task_ref: pickup.locationTaskRef,
              expected_resolution_version: 2,
            },
          },
        });
      });

      /** The caller turns down the only pickup found, and the provider still
       * knows no other. */
      async function turnedDown(c: Call) {
        const { pickup, dropoff } = await searchBoth(c);
        const refined = await c.resolve({
          mode: "refine",
          field: "pickup",
          location_task_ref: pickup.locationTaskRef,
          expected_resolution_version: 1,
          description: "上車不是那裡",
          clue_updates: [],
          reject_candidate_refs: [pickup.candidateRefs[0]!],
        });
        expect(refined.data.candidates).toEqual([]);
        return { pickup, dropoff };
      }

      const refine = async (
        c: Call,
        found: { locationTaskRef: string },
        version: number,
      ) => {
        const { data } = await c.resolve({
          mode: "refine",
          field: "pickup",
          location_task_ref: found.locationTaskRef,
          expected_resolution_version: version,
          description: "上車地點靠近診所",
          clue_updates: [{ op: "set", field: "landmark", value: "診所" }],
        });
        return {
          field: "pickup" as const,
          taskRef: String(data.task_ref),
          locationTaskRef: String(data.location_task_ref),
          version: Number(data.resolution_version),
          candidateRefs: (data.candidates as { candidate_ref: string }[]).map(
            (candidate) => candidate.candidate_ref,
          ),
        };
      };

      it.each([
        [
          "a new search",
          async (c) => {
            const { dropoff } = await turnedDown(c);
            return { again: await c.search("pickup"), dropoff };
          },
        ],
        [
          "a new search on the same task",
          async (c) => {
            const { pickup, dropoff } = await turnedDown(c);
            return { again: await c.search("pickup", pickup.taskRef), dropoff };
          },
        ],
        [
          "a second new search on the same task",
          async (c) => {
            const { pickup, dropoff } = await turnedDown(c);
            await c.search("pickup", pickup.taskRef);
            return { again: await c.search("pickup", pickup.taskRef), dropoff };
          },
        ],
        [
          "a refine of the new search",
          async (c) => {
            const { dropoff } = await turnedDown(c);
            const found = await c.search("pickup");
            return { again: await refine(c, found, 1), dropoff };
          },
        ],
        [
          "a refine of an older search",
          async (c) => {
            const older = await c.search("pickup");
            const { dropoff } = await turnedDown(c);
            return { again: await refine(c, older, 1), dropoff };
          },
        ],
      ] as [
        string,
        (c: Call) => Promise<{
          again: Awaited<ReturnType<Call["search"]>>;
          dropoff: Awaited<ReturnType<Call["search"]>>;
        }>,
      ][])(
        "a place the caller turned down that %s finds again, until the caller wants it",
        async (_label, findAgain) => {
          const c = await h.startCall();
          const { again, dropoff } = await findAgain(c);
          expect(again.candidateRefs).toHaveLength(1);
          for (const ref of [
            again.candidateRefs[0]!,
            again.locationTaskRef,
            again.taskRef,
          ]) {
            const result = await refused(c, () =>
              c.book(ref, dropoff.candidateRefs[0]!),
            );
            // Not a call to send as given: the caller has to be asked first.
            expect(stepFor(result, "pickup")).toEqual({
              status: "caller_confirmation_required",
              candidates: [
                expect.objectContaining({
                  candidate_ref: again.candidateRefs[0],
                  label: "測試地點P1",
                  turned_down_earlier: true,
                }),
              ],
              next_call: {
                name: "resolve_location",
                args: {
                  field: "pickup",
                  mode: "select",
                  location_task_ref: again.locationTaskRef,
                  expected_resolution_version: again.version,
                },
              },
              fill: ["candidate_ref"],
            });
            expect(result.error_message).toContain(
              "caller_confirmation_required",
            );
            expect(result.error_message!.length).toBeLessThanOrEqual(1000);
          }
          // The caller says it was right after all.
          const chosen = await c.select(again);
          expect(chosen.outcome, JSON.stringify(chosen)).toBe("ok");
          const booked = await c.book(
            String(chosen.data.location_ref),
            dropoff.candidateRefs[0]!,
          );
          expect(booked.outcome, JSON.stringify(booked)).toBe("ok");
          expect(booked.data.authoritative_readback).toContain(
            "上車地點 測試市測試路P1號",
          );
          // Their choice stands when it has to be renewed.
          await c.expire(again.locationTaskRef);
          const expired = await c.book(
            String(chosen.data.location_ref),
            dropoff.candidateRefs[0]!,
            { task_ref: String(booked.data.task_ref) },
          );
          expect(expired.outcome, JSON.stringify(expired)).toBe("rejected");
          expect(stepFor(expired, "pickup").status).toBe("select_required");
        },
      );

      it("a turned-down place among several, and marks it in the choice", async () => {
        const c = await h.startCall();
        const { dropoff } = await turnedDown(c);
        c.geo.answers.pickup = [place("P1"), place("P2")];
        const again = await c.search("pickup");
        const result = await refused(c, () =>
          c.book(again.taskRef, dropoff.candidateRefs[0]!),
        );
        const step = stepFor(result, "pickup");
        expect(step).toMatchObject({
          status: "candidate_choice_required",
          candidates: [
            {
              candidate_ref: again.candidateRefs[0],
              turned_down_earlier: true,
            },
            { candidate_ref: again.candidateRefs[1] },
          ],
        });
        expect((step.candidates as object[])[1]).not.toHaveProperty(
          "turned_down_earlier",
        );
      });

      it("a turned-down candidate that is still listed on the row", async () => {
        const c = await h.startCall();
        const { pickup, dropoff } = await searchBoth(c);
        await h
          .read()
          .query(
            "UPDATE voice.location_task SET rejected_candidate_refs=$2::jsonb WHERE location_task_ref=$1",
            [
              pickup.locationTaskRef,
              JSON.stringify([pickup.candidateRefs[0], "place:stable-P1"]),
            ],
          );
        const result = await refused(c, () =>
          c.book(pickup.candidateRefs[0]!, dropoff.candidateRefs[0]!),
        );
        expect(stepFor(result, "pickup").status).toBe("details_required");
      });

      it("an expired search, but returns the select that renews it", async () => {
        const c = await h.startCall();
        const { pickup, dropoff } = await searchBoth(c);
        await c.expire(pickup.locationTaskRef);
        const result = await refused(c, () =>
          c.book(pickup.candidateRefs[0]!, dropoff.candidateRefs[0]!),
        );
        expect(stepFor(result, "pickup")).toMatchObject({
          status: "select_required",
          next_call: {
            args: {
              mode: "select",
              location_task_ref: pickup.locationTaskRef,
              expected_resolution_version: 1,
              candidate_ref: pickup.candidateRefs[0],
            },
          },
        });
      });

      it("a candidate from an earlier version of the search", async () => {
        const c = await h.startCall();
        const { pickup, dropoff } = await searchBoth(c);
        await c.resolve({
          mode: "refine",
          field: "pickup",
          location_task_ref: pickup.locationTaskRef,
          expected_resolution_version: 1,
          description: "上車地點靠近診所",
          clue_updates: [{ op: "set", field: "landmark", value: "診所" }],
        });
        const result = await refused(c, () =>
          c.book(pickup.candidateRefs[0]!, dropoff.candidateRefs[0]!),
        );
        expect(stepFor(result, "pickup")).toMatchObject({
          status: "select_required",
          next_call: { args: { expected_resolution_version: 2 } },
        });
        expect(stepFor(result, "pickup").next_call.args.candidate_ref).not.toBe(
          pickup.candidateRefs[0],
        );
      });

      it("when the search changes while the provider is being asked", async () => {
        const c = await h.startCall();
        const { pickup, dropoff } = await searchBoth(c);
        c.geo.duringResolve = async (placeId) => {
          if (placeId !== "stable-P1") return;
          await h
            .read()
            .query(
              "UPDATE voice.location_task SET resolution_version=resolution_version+1 WHERE location_task_ref=$1",
              [pickup.locationTaskRef],
            );
        };
        const result = await c.book(
          pickup.candidateRefs[0]!,
          dropoff.candidateRefs[0]!,
        );
        expect(result.outcome).toBe("rejected");
        expect(await c.counts()).toEqual({ orders: 0, proposals: 0 });
        expect((await c.locationRows())[0]).toMatchObject({
          resolution_version: 2,
          location_ref: null,
        });
        expect(stepFor(result, "pickup")).toMatchObject({
          status: "select_required",
          next_call: { args: { expected_resolution_version: 2 } },
        });
      });

      it("a reference from another call, and says nothing about that call", async () => {
        const other = await h.startCall();
        const theirs = await searchBoth(other);
        const c = await h.startCall();
        const dropoff = await c.search("dropoff");
        for (const ref of [
          theirs.pickup.candidateRefs[0]!,
          theirs.pickup.locationTaskRef,
          theirs.pickup.taskRef,
        ]) {
          const result = await refused(c, () =>
            c.book(ref, dropoff.candidateRefs[0]!),
          );
          expect(stepFor(result, "pickup")).toEqual({
            status: "search_required",
            next_call: {
              name: "resolve_location",
              args: { field: "pickup", mode: "search" },
            },
            fill: ["description"],
          });
        }
        expect((await other.locationRows())[0]).toMatchObject({
          resolution_version: 1,
          location_ref: null,
        });
      });

      it("a reference that belongs to the other stop", async () => {
        const c = await h.startCall();
        const { pickup, dropoff } = await searchBoth(c);
        for (const swap of [
          [dropoff.candidateRefs[0]!, pickup.candidateRefs[0]!],
          [dropoff.locationTaskRef, pickup.locationTaskRef],
        ] as const) {
          const result = await refused(c, () => c.book(...swap));
          expect(stepFor(result, "pickup").next_call.args).toMatchObject({
            field: "pickup",
            location_task_ref: pickup.locationTaskRef,
          });
          expect(stepFor(result, "dropoff").next_call.args).toMatchObject({
            field: "dropoff",
            location_task_ref: dropoff.locationTaskRef,
          });
        }
      });

      it("a search the caller has since replaced with another one", async () => {
        const c = await h.startCall();
        const { pickup, dropoff } = await searchBoth(c);
        c.geo.answers.pickup = [place("P2")];
        const newer = await c.search("pickup");
        const result = await refused(c, () =>
          c.book(pickup.candidateRefs[0]!, dropoff.candidateRefs[0]!),
        );
        expect(stepFor(result, "pickup").next_call.args).toMatchObject({
          location_task_ref: newer.locationTaskRef,
        });
      });

      it.each(["測試市測試路P1號", "locref_made_up"])(
        "text that is not a reference (%s)",
        async (text) => {
          const c = await h.startCall();
          const { dropoff } = await searchBoth(c);
          await refused(c, () => c.book(text, dropoff.candidateRefs[0]!));
        },
      );
    });

    describe("hands back a call the model can send as is", () => {
      it("reaches a proposal through next_call alone", async () => {
        const c = await h.startCall();
        await searchBoth(c);
        const rejected = await c.book("上車地點", "下車地點");
        expect(rejected).toMatchObject({
          error_code: "LOCATION_AMBIGUOUS",
          suggested_next_actions: ["resolve_location"],
        });
        expect(rejected.error_message!.length).toBeLessThanOrEqual(1000);
        const refs: string[] = [];
        for (const field of ["pickup", "dropoff"] as const) {
          const step = stepFor(rejected, field);
          expect(step.fill).toBeUndefined();
          const call = voiceAgentToolCallSchema.parse(step.next_call);
          const chosen = await c.tool(call);
          expect(chosen.outcome, JSON.stringify(chosen)).toBe("ok");
          refs.push(String(chosen.data.location_ref));
        }
        // One stop is ready. The next rejection says which ref to reuse.
        const half = await c.book(refs[0]!, "下車地點");
        expect(half.suggested_next_actions).toEqual(["prepare_booking"]);
        expect(stepFor(half, "dropoff")).toMatchObject({
          status: "already_selected",
          location_ref: refs[1],
        });
        const booked = await c.book(refs[0]!, refs[1]!);
        expect(booked.outcome, JSON.stringify(booked)).toBe("ok");
      });
    });

    describe("keeps the checks of an explicit select", () => {
      it("rejects a stop where stopping is prohibited", async () => {
        const geo = new SyntheticGeo();
        geo.answers.pickup = [
          place("P1", IN_AREA, { curbsideStopAllowed: false }),
        ];
        const c = await h.startCall(geo);
        const { pickup, dropoff } = await searchBoth(c);
        const result = await c.book(
          pickup.candidateRefs[0]!,
          dropoff.candidateRefs[0]!,
        );
        expect(result).toMatchObject({
          outcome: "rejected",
          error_code: "PICKUP_NOT_SERVICEABLE",
        });
        expect(stepFor(result, "pickup")).toMatchObject({
          status: "details_required",
          operational_status: "ineligible",
          unresolved_constraints: ["curbside_stopping_prohibited"],
        });
        expect(await c.counts()).toEqual({ orders: 0, proposals: 0 });
      });

      it("rejects an unapproved zone for an autonomous vehicle", async () => {
        const c = await h.startCall(new SyntheticGeo(), {
          runtimeProfileCode: "av_pilot",
          approvedPickupZones: ["approved-zone"],
        });
        const { pickup, dropoff } = await searchBoth(c);
        const result = await c.book(
          pickup.candidateRefs[0]!,
          dropoff.candidateRefs[0]!,
        );
        expect(result.error_code).toBe("PICKUP_NOT_SERVICEABLE");
        expect(await c.counts()).toEqual({ orders: 0, proposals: 0 });
      });

      it("asks for the entrance when the place requires one", async () => {
        const geo = new SyntheticGeo();
        geo.answers.pickup = [
          place("P1", IN_AREA, { requiresEntranceSelection: true }),
        ];
        const c = await h.startCall(geo);
        const { pickup, dropoff } = await searchBoth(c);
        const result = await c.book(
          pickup.candidateRefs[0]!,
          dropoff.candidateRefs[0]!,
        );
        expect(result.outcome).toBe("rejected");
        expect(stepFor(result, "pickup")).toMatchObject({
          status: "details_required",
          unresolved_constraints: ["entrance_selection_required"],
          next_call: { args: { mode: "refine" } },
        });
        expect(await c.counts()).toEqual({ orders: 0, proposals: 0 });
      });

      it("asks which pickup point when one place has several", async () => {
        const points = [
          { pickup_point_ref: "pp_north", label: "北側入口" },
          { pickup_point_ref: "pp_south", label: "南側入口" },
        ];
        const geo = new SyntheticGeo();
        geo.answers.pickup = [
          place("P1", IN_AREA, { pickupPointOptions: points }),
        ];
        const c = await h.startCall(geo);
        const { pickup, dropoff } = await searchBoth(c);
        const refs = [
          pickup.candidateRefs[0]!,
          dropoff.candidateRefs[0]!,
        ] as const;
        const result = await refused(c, () => c.book(...refs));
        expect(stepFor(result, "pickup")).toMatchObject({
          status: "candidate_choice_required",
          pickup_point_options: points,
          fill: ["pickup_point_ref"],
        });
        await refused(c, () => c.book(...refs, { pickup_point_ref: "pp_x" }));
        const booked = await c.book(...refs, { pickup_point_ref: "pp_south" });
        expect(booked.outcome, JSON.stringify(booked)).toBe("ok");
      });

      it("creates no order outside the service area", async () => {
        const geo = new SyntheticGeo();
        geo.answers.pickup = [place("P1", OUT_OF_AREA)];
        const c = await h.startCall(geo);
        const { pickup, dropoff } = await searchBoth(c);
        const booked = await c.book(
          pickup.candidateRefs[0]!,
          dropoff.candidateRefs[0]!,
        );
        const shown = await c.present(String(booked.data.proposal_ref));
        const done = await c.answer(
          String(booked.data.proposal_ref),
          String(shown.data.confirmation_id),
          "confirm",
        );
        expect(done).toMatchObject({
          outcome: "rejected",
          error_code: "PICKUP_NOT_SERVICEABLE",
        });
        expect((await c.counts()).orders).toBe(0);
      });

      it("answers with a rejection when the provider fails, so the call goes on", async () => {
        const c = await h.startCall();
        const { pickup, dropoff } = await searchBoth(c);
        c.geo.resolveFailure = new Error("synthetic provider outage");
        const result = await refused(c, () =>
          c.book(pickup.candidateRefs[0]!, dropoff.candidateRefs[0]!),
        );
        expect(JSON.stringify(result)).not.toContain("synthetic provider");
        expect(stepFor(result, "pickup").status).toBe("select_required");
        c.geo.resolveFailure = undefined;
        const booked = await c.book(
          pickup.candidateRefs[0]!,
          dropoff.candidateRefs[0]!,
        );
        expect(booked.outcome, JSON.stringify(booked)).toBe("ok");
      });
    });

    describe("does not complete a missed select for an existing order", () => {
      /** An order confirmed on this call, then a new dropoff search. */
      async function orderedThenSearched() {
        const c = await h.startCall();
        const { pickup, dropoff } = await searchBoth(c);
        const booked = await c.book(
          pickup.candidateRefs[0]!,
          dropoff.candidateRefs[0]!,
          {
            timing: {
              mode: "scheduled",
              pickup_at: new Date(Date.now() + 6 * 3_600_000).toISOString(),
              time_zone: "Asia/Taipei",
            },
          },
        );
        const shown = await c.present(String(booked.data.proposal_ref));
        const done = await c.answer(
          String(booked.data.proposal_ref),
          String(shown.data.confirmation_id),
          "confirm",
        );
        expect(done.outcome, JSON.stringify(done)).toBe("ok");
        c.geo.answers.dropoff = [place("D2", { lat: 25.063, lng: 121.524 })];
        const moved = await c.search("dropoff");
        return {
          c,
          pickup,
          moved,
          bookingRef: String(done.data.booking_ref),
        };
      }

      const nextSelect = (
        moved: Awaited<ReturnType<Call["search"]>>,
      ): object => ({
        status: "select_required",
        next_call: {
          args: {
            location_task_ref: moved.locationTaskRef,
            candidate_ref: moved.candidateRefs[0],
          },
        },
      });

      it("when it is being changed", async () => {
        const { c, moved, bookingRef } = await orderedThenSearched();
        const before = [await c.locationRows(), await c.counts()];
        const changed = await c.tool({
          name: "prepare_booking_change",
          args: {
            booking_ref: bookingRef,
            changes: { dropoff_location_ref: moved.candidateRefs[0]! },
          },
        });
        expect(changed).toMatchObject({
          outcome: "rejected",
          error_code: "LOCATION_AMBIGUOUS",
        });
        expect([await c.locationRows(), await c.counts()]).toEqual(before);
        expect(stepFor(changed, "dropoff")).toMatchObject(nextSelect(moved));
      });

      it("when it is being replaced by another vehicle", async () => {
        const { c, pickup, moved, bookingRef } = await orderedThenSearched();
        // The worker's bookkeeping has no entry for a replacement request,
        // which is not part of this change. Ask the API directly.
        const asked = await c.direct({
          name: "prepare_booking_change",
          args: {
            booking_ref: bookingRef,
            changes: {
              passenger_count: 6,
              required_capabilities: ["wheelchair"],
            },
          },
        });
        const taskRef = String(asked.data.task_ref);
        expect(taskRef, JSON.stringify(asked)).toMatch(/^task_rebook_/);
        const before = [await c.locationRows(), await c.counts()];
        const replaced = await c.direct({
          name: "prepare_booking",
          args: {
            task_ref: taskRef,
            pickup_location_ref: pickup.candidateRefs[0]!,
            dropoff_location_ref: moved.candidateRefs[0]!,
            timing: { mode: "on_demand" },
            passenger_count: 6,
            required_capabilities: ["wheelchair"],
          },
        });
        expect(replaced).toMatchObject({
          outcome: "rejected",
          error_code: "LOCATION_AMBIGUOUS",
        });
        expect([await c.locationRows(), await c.counts()]).toEqual(before);
        expect(stepFor(replaced, "dropoff")).toMatchObject(nextSelect(moved));
      });
    });

    describe("a select that is sent again", () => {
      it("replays B01-reject: three repeats return the selection already made", async () => {
        const c = await h.startCall();
        const { pickup, dropoff } = await searchBoth(c);
        const chosenPickup = await c.select(pickup);
        const first = await c.select(dropoff);
        expect(first.outcome).toBe("ok");
        const before = await c.locationRows();
        for (let i = 0; i < 3; i++) {
          const again = await c.select(dropoff);
          expect(again.outcome, JSON.stringify(again)).toBe("ok");
          expect(again.data).toEqual({
            ...first.data,
            idempotent_replay: true,
          });
        }
        expect(await c.locationRows()).toEqual(before);
        expect(c.geo.resolved).toHaveLength(2);
        const booked = await c.book(
          String(chosenPickup.data.location_ref),
          String(first.data.location_ref),
        );
        expect(booked.outcome, JSON.stringify(booked)).toBe("ok");
        // Once the stop is part of a proposal, an old select is stale again.
        // It must not retire that proposal either.
        expect(await c.select(dropoff)).toMatchObject({
          outcome: "rejected",
          error_code: "ORDER_VERSION_CHANGED",
        });
        const shown = await c.present(String(booked.data.proposal_ref));
        expect(shown.outcome, JSON.stringify(shown)).toBe("ok");
      });

      it.each([
        [
          "names another candidate",
          (_c, s) => ({ candidate_ref: s.candidateRefs[1]! }),
        ],
        [
          "expects a version that was never issued",
          () => ({ expected_resolution_version: 9 }),
        ],
        [
          "follows a refine",
          async (c, s) => {
            await c.resolve({
              mode: "refine",
              field: "pickup",
              location_task_ref: s.locationTaskRef,
              expected_resolution_version: 2,
              description: "上車地點靠近診所",
              clue_updates: [{ op: "set", field: "landmark", value: "診所" }],
            });
            return {};
          },
        ],
        [
          "follows the selection's expiry",
          async (c, s) => {
            await c.expire(s.locationTaskRef);
            return {};
          },
        ],
      ] as [
        string,
        (
          c: Call,
          s: Awaited<ReturnType<Call["search"]>>,
        ) => object | Promise<object>,
      ][])("is still rejected when it %s", async (_label, change) => {
        const c = await h.startCall();
        c.geo.answers.pickup = [place("P1"), place("P2")];
        const pickup = await c.search("pickup");
        expect((await c.select(pickup)).outcome).toBe("ok");
        const over = await change(c, pickup);
        const before = await c.locationRows();
        const again = await c.select(pickup, over);
        expect(again).toMatchObject({
          outcome: "rejected",
          error_code: "ORDER_VERSION_CHANGED",
        });
        expect(await c.locationRows()).toEqual(before);
      });

      it("is not answered for another call or another stop", async () => {
        const other = await h.startCall();
        const theirs = await other.search("pickup");
        await other.select(theirs);
        const c = await h.startCall();
        for (const attempt of [
          () => c.select(theirs),
          () => other.select({ ...theirs, field: "dropoff" }),
        ])
          expect(await attempt()).toMatchObject({
            outcome: "rejected",
            error_code: "RESOURCE_NOT_ACCESSIBLE",
          });
      });
    });
  },
);
