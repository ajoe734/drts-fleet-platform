import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  connectionString,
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

    async function draft(decision: "reject" | "correct") {
      const call = await h.startCall();
      const from = await call.search("pickup");
      const to = await call.search("dropoff");
      const pickup = String((await call.select(from)).data.location_ref);
      const dropoff = String((await call.select(to)).data.location_ref);
      const first = await call.book(pickup, dropoff);
      expect(first.outcome, JSON.stringify(first)).toBe("ok");
      const task = String(first.data.task_ref);
      expect([from.taskRef, to.taskRef]).not.toContain(task);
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

    it("run39 changes on-demand to scheduled without task_ref after rejection", async () => {
      const { call, pickup, dropoff, task, operation, proposal } =
        await draft("reject");
      const timing = {
        mode: "scheduled" as const,
        pickup_at: new Date(Date.now() + 5 * 60 * 60_000).toISOString(),
        time_zone: "Asia/Taipei",
      };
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
    });
  },
);
