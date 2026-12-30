import { describe, expect, it } from "vitest";
import { NativeProviderRecovery } from "../../../apps/voice-media-worker/src/server/native-provider-recovery";

// native-voice-route uses tasks.rejection before it dispatches to the API.
// No transport is needed to exercise the real per-call record and gate.
describe("a passenger-count correction on the same route", () => {
  it.each(["reject", "correct"] as const)(
    "forwards the edit only after %s",
    (decision) => {
      const worker = new NativeProviderRecovery(
        { api: {} as never, signal: new AbortController().signal },
        { voiceSessionId: "session_1" } as never,
        {} as never,
        () => true,
        () => undefined,
        () => undefined,
      );
      const prepare = (passenger_count: number) => ({
        name: "prepare_booking" as const,
        args: {
          pickup_location_ref: "locref_pickup",
          dropoff_location_ref: "locref_dropoff",
          timing: { mode: "on_demand" as const },
          passenger_count,
        },
      });
      const proposal_ref = "prop_original";
      worker.recordToolResult(
        prepare(1),
        "initial",
        {
          tool: "prepare_booking",
          outcome: "ok",
          correlation_ref: "exec_initial",
          data: {
            task_ref: "task_trip",
            operation_ref: "op_book_trip",
            proposal_ref,
            effect: "create_booking",
          },
        },
        false,
      );
      expect(worker.tasks.rejection(prepare(2), "early")?.outcome).toBe(
        "rejected",
      );
      worker.recordToolResult(
        { name: "present_confirmation", args: { proposal_ref } },
        "read",
        {
          tool: "present_confirmation",
          outcome: "ok",
          correlation_ref: "exec_read",
          data: { proposal_ref, confirmation_id: "confirmation_1" },
        },
        false,
      );
      worker.recordToolResult(
        { name: "respond_to_confirmation", args: { proposal_ref, decision } },
        "answer",
        {
          tool: "respond_to_confirmation",
          outcome: "ok",
          correlation_ref: "exec_answer",
          data: {
            proposal_ref,
            confirmation_id: "confirmation_1",
            decision_status: decision === "reject" ? "rejected" : "corrected",
          },
        },
        false,
      );
      expect(worker.tasks.rejection(prepare(2), "edit")).toBeUndefined();
    },
  );
});
