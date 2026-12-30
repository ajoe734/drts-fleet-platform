import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { VoiceToolGatewayService } from "../../../apps/api/src/modules/voice-booking/voice-tool-gateway.service";
import {
  connectionString,
  place,
  createCallHarness,
} from "../../unit/voice-location-select-missed-20261223/postgres-call";

// The actual media worker snapshot, tool gateway, readback completion, caller
// answer and PostgreSQL repositories. Only the provider, caller and capability
// signature are synthetic (see postgres-call.ts).
describe.skipIf(!connectionString)(
  "prepare_booking after readback (PostgreSQL)",
  () => {
    const h = createCallHarness();
    beforeAll(() => h.open(), 60_000);
    afterAll(() => h.close(), 60_000);

    async function draft(decision: "reject" | "correct", sharedTask = false) {
      const call = await h.startCall();
      const from = await call.search("pickup");
      const to = await call.search(
        "dropoff",
        sharedTask ? from.taskRef : undefined,
      );
      const pickup = String((await call.select(from)).data.location_ref);
      const dropoff = String((await call.select(to)).data.location_ref);
      const first = await call.book(
        pickup,
        dropoff,
        sharedTask ? { task_ref: from.taskRef } : {},
      );
      expect(first.outcome, JSON.stringify(first)).toBe("ok");
      const task = String(first.data.task_ref);
      if (sharedTask) expect(task).toBe(from.taskRef);
      else expect([from.taskRef, to.taskRef]).not.toContain(task);
      const proposal = String(first.data.proposal_ref);
      const shown = await call.present(proposal);
      expect(shown.outcome, JSON.stringify(shown)).toBe("ok");
      const answer = await call.answer(
        proposal,
        String(shown.data.confirmation_id),
        decision,
      );
      expect(answer).toMatchObject({
        outcome: "ok",
        data: {
          decision_status: decision === "reject" ? "rejected" : "corrected",
        },
      });
      expect(await call.counts()).toEqual({ proposals: 1, orders: 0 });
      return {
        call,
        from,
        to,
        pickup,
        dropoff,
        task,
        proposal,
        operation: first.data.operation_ref,
      };
    }

    function scheduled() {
      return {
        mode: "scheduled" as const,
        pickup_at: new Date(Date.now() + 5 * 60 * 60_000).toISOString(),
        time_zone: "Asia/Taipei",
      };
    }

    it("run39 changes on-demand to scheduled without task_ref after rejection", async () => {
      const { call, pickup, dropoff, task, operation, proposal } =
        await draft("reject");
      const timing = scheduled();
      const second = await call.book(pickup, dropoff, { timing });
      expect(second, JSON.stringify(second)).toMatchObject({
        outcome: "ok",
        data: {
          task_ref: task,
          operation_ref: operation,
          timing_mode: "scheduled",
        },
      });
      const next = String(second.data.proposal_ref);
      expect(next).not.toBe(proposal);
      const old = await h.repository.findProposalByRef(proposal);
      expect(old).toMatchObject({ proposalVersion: 1, status: "invalidated" });
      expect(await h.repository.findProposalByRef(next)).toMatchObject({
        proposalVersion: 2,
        intentId: old!.intentId,
        status: "prepared",
        locationEvidenceRefs: [pickup, dropoff],
        payload: { taskRef: task, timing },
      });
      expect(await call.counts()).toEqual({ proposals: 2, orders: 0 });
      expect(await h.repository.listSessionIntents(call.sid)).toHaveLength(1);
      // Bypass the worker's local retirement check to exercise the API itself.
      expect(
        await call.direct({
          name: "present_confirmation",
          args: { proposal_ref: proposal },
        }),
      ).toMatchObject({ outcome: "rejected", error_code: "PROPOSAL_EXPIRED" });
      const shown = await call.present(next);
      expect(shown.outcome, JSON.stringify(shown)).toBe("ok");
      expect(shown.data.authoritative_readback).toContain("預約");
      expect(
        await call.direct({
          name: "respond_to_confirmation",
          args: { proposal_ref: proposal, decision: "confirm" },
        }),
      ).toMatchObject({ outcome: "rejected" });
      expect(await call.counts()).toEqual({ proposals: 2, orders: 0 });
      const booked = await call.answer(
        next,
        String(shown.data.confirmation_id),
        "confirm",
      );
      expect(booked.outcome, JSON.stringify(booked)).toBe("ok");
      expect(await call.counts()).toEqual({ proposals: 2, orders: 1 });
      expect(
        (await call.book(pickup, dropoff, { timing: scheduled() })).outcome,
      ).toBe("rejected");
      expect(await call.counts()).toEqual({ proposals: 2, orders: 1 });
    });

    it.each([false, true])(
      "the API changes only passenger_count and replays the same event (shared task = %s)",
      async (sharedTask) => {
        const { call, pickup, dropoff, task, operation } = await draft(
          "correct",
          sharedTask,
        );
        const edit = {
          name: "prepare_booking" as const,
          args: {
            pickup_location_ref: pickup,
            dropoff_location_ref: dropoff,
            timing: { mode: "on_demand" },
            passenger_count: 2,
          },
        };
        // Capture the actual trusted event so the replay has the same execution
        // ref and generation. Both calls execute the real gateway.
        const observed = vi.spyOn(
          VoiceToolGatewayService.prototype,
          "executeToolCall",
        );
        try {
          const second = await call.direct(edit);
          expect(second).toMatchObject({
            outcome: "ok",
            data: { task_ref: task, operation_ref: operation },
          });
          expect(second.data.authoritative_readback).toContain("乘客 2 位");
          const gateway = observed.mock.contexts[0] as VoiceToolGatewayService;
          const [request] = observed.mock.calls[0]!;
          expect(await gateway.executeToolCall(request)).toEqual(second);
          expect(
            await h.repository.findProposalByRef(
              String(second.data.proposal_ref),
            ),
          ).toMatchObject({
            proposalVersion: 2,
            payload: { taskRef: task, passengerCount: 2 },
          });
          expect((await call.direct(edit)).outcome).toBe("rejected");
          expect(await call.counts()).toEqual({ proposals: 2, orders: 0 });
          expect(await h.repository.listSessionIntents(call.sid)).toHaveLength(
            1,
          );
        } finally {
          observed.mockRestore();
        }
      },
    );

    it.each(["pickup", "dropoff"] as const)(
      "keeps the other selection when correcting %s in place",
      async (field) => {
        const { call, pickup, dropoff, task, operation, from, to } =
          await draft("correct");
        const location = field === "pickup" ? from : to;
        call.geo.answers[field] = [place("NEW", { lat: 25.061, lng: 121.521 })];
        const refined = await call.resolve({
          mode: "refine",
          field,
          location_task_ref: location.locationTaskRef,
          expected_resolution_version: location.version + 1,
          description: field === "pickup" ? "更正上車地點" : "更正下車地點",
          clue_updates: [{ op: "set", field: "landmark", value: "診所" }],
        });
        expect(refined.outcome, JSON.stringify(refined)).toBe("needs_input");
        const [candidate] = refined.data.candidates as [
          { candidate_ref: string },
        ];
        const selected = await call.select(location, {
          expected_resolution_version: Number(refined.data.resolution_version),
          candidate_ref: candidate.candidate_ref,
        });
        expect(selected.outcome, JSON.stringify(selected)).toBe("ok");
        const changed = String(selected.data.location_ref);
        const refs =
          field === "pickup" ? [changed, dropoff] : [pickup, changed];
        const second = await call.book(refs[0]!, refs[1]!);
        expect(second).toMatchObject({
          outcome: "ok",
          data: { task_ref: task, operation_ref: operation },
        });
        expect(second.data.authoritative_readback).toContain("測試路NEW號");
        expect(
          await h.repository.findProposalByRef(
            String(second.data.proposal_ref),
          ),
        ).toMatchObject({
          proposalVersion: 2,
          locationEvidenceRefs: refs,
        });
        expect(await call.counts()).toEqual({ proposals: 2, orders: 0 });
      },
    );

    it("keeps the original dropoff when a new pickup is selected on the booking task", async () => {
      const { call, task, operation, dropoff } = await draft("reject");
      call.geo.answers.pickup = [place("NEW", { lat: 25.061, lng: 121.521 })];
      const pickup = await call.select(await call.search("pickup", task));
      expect(pickup.outcome).toBe("ok");
      const second = await call.book(String(pickup.data.location_ref), dropoff);
      expect(second).toMatchObject({
        outcome: "ok",
        data: { task_ref: task, operation_ref: operation },
      });
      expect(await call.counts()).toEqual({ proposals: 2, orders: 0 });
    });

    it("does not combine the stops of two declined booking tasks", async () => {
      const { call, pickup, dropoff, task } = await draft("reject");
      const from = await call.select(await call.search("pickup"));
      const to = await call.select(await call.search("dropoff"));
      const otherPickup = String(from.data.location_ref);
      const otherDropoff = String(to.data.location_ref);
      const other = await call.book(otherPickup, otherDropoff, {
        timing: scheduled(),
      });
      expect(other.outcome, JSON.stringify(other)).toBe("ok");
      expect(other.data.task_ref).not.toBe(task);
      const proposal = String(other.data.proposal_ref);
      const shown = await call.present(proposal);
      const refused = await call.answer(
        proposal,
        String(shown.data.confirmation_id),
        "reject",
      );
      expect(refused.data.decision_status).toBe("rejected");
      for (const [start, end] of [
        [pickup, otherDropoff],
        [otherPickup, dropoff],
      ] as const) {
        expect(
          await call.book(start, end, { timing: scheduled() }),
        ).toMatchObject({
          outcome: "rejected",
          error_code: "RESOURCE_NOT_ACCESSIBLE",
          suggested_next_actions: ["resolve_location"],
        });
      }
      expect(await call.counts()).toEqual({ proposals: 2, orders: 0 });
      expect(await h.repository.listSessionIntents(call.sid)).toHaveLength(2);
    });

    it("never infers ownership from one matching stop or an explicit foreign task", async () => {
      const { call, pickup, dropoff } = await draft("reject");
      const other = await call.search("pickup");
      const different = String((await call.select(other)).data.location_ref);
      for (const attempt of [
        () => call.book(different, dropoff, { timing: scheduled() }),
        () =>
          call.book(pickup, dropoff, {
            timing: scheduled(),
            task_ref: other.taskRef,
          }),
      ]) {
        const refused = await attempt();
        expect(refused).toMatchObject({
          outcome: "rejected",
          error_code: "RESOURCE_NOT_ACCESSIBLE",
          suggested_next_actions: ["resolve_location"],
        });
        expect(refused.error_message).toMatch(
          /resolve_location.*select.*task_ref/,
        );
        expect(JSON.stringify(refused)).not.toMatch(
          /測試路|09\d{8}|Error:|SELECT |locref_/,
        );
      }
      expect(await call.counts()).toEqual({ proposals: 1, orders: 0 });
    });

    it("rejects expired selections and those from another session after a real rejection", async () => {
      const { call, pickup, dropoff, from } = await draft("reject");
      const foreign = await h.startCall();
      const other = await foreign.select(await foreign.search("pickup"));
      expect(
        (
          await call.book(String(other.data.location_ref), dropoff, {
            timing: scheduled(),
          })
        ).outcome,
      ).toBe("rejected");
      await call.expire(from.locationTaskRef);
      const result = await call.book(pickup, dropoff, { timing: scheduled() });
      expect(result.outcome).toBe("rejected");
      expect(result.error_message).toContain("resolve_location");
      expect(await call.counts()).toEqual({ proposals: 1, orders: 0 });
      expect(await foreign.counts()).toEqual({ proposals: 0, orders: 0 });
    });

    it.each(["pending", "accepted", "bound", "replacement"] as const)(
      "does not resume across the %s boundary",
      async (state) => {
        const { call, pickup, dropoff, proposal } = await draft("reject");
        // Simulate a state transition after the worker saved its draft.
        if (state === "pending")
          await h
            .read()
            .query(
              "UPDATE voice.session SET commit_status='pending' WHERE voice_session_id=$1",
              [call.sid],
            );
        if (state === "accepted")
          await h
            .read()
            .query(
              "UPDATE voice.confirmation SET state='accepted', decision='confirm', confirmed_at=now() WHERE voice_session_id=$1",
              [call.sid],
            );
        if (state === "bound") {
          const prior = await h.repository.findProposalByRef(proposal);
          await h.repository.bindIntentResource({
            intentId: prior!.intentId,
            targetResourceRef: "order_other",
            status: "drafting",
          });
        }
        if (state === "replacement")
          await h
            .read()
            .query(
              "UPDATE voice.proposal SET readback_version='rebook-v2' WHERE proposal_ref=$1",
              [proposal],
            );
        const refused = await call.book(pickup, dropoff, {
          timing: scheduled(),
        });
        expect(refused.outcome, JSON.stringify(refused)).toBe("rejected");
        expect(await call.counts()).toEqual({ proposals: 1, orders: 0 });
        expect(await h.repository.listSessionIntents(call.sid)).toHaveLength(1);
      },
    );
  },
);
