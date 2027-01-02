import { describe, expect, it } from "vitest";
import type {
  VoiceAgentToolCall,
  VoiceToolExecutionResult,
} from "@drts/contracts";
import { NativeProviderRecovery } from "../../../apps/voice-media-worker/src/server/native-provider-recovery";

const proposal_ref = "prop_original";
const confirmation_id = "confirmation_1";
const binding = {
  task_ref: "task_trip",
  operation_ref: "op_book_trip",
  effect: "create_booking",
};
type BookingArgs = Extract<
  VoiceAgentToolCall,
  { name: "prepare_booking" }
>["args"];
const prepare = (
  passenger_count: number,
  extra: Partial<BookingArgs> = {},
) => ({
  name: "prepare_booking" as const,
  args: {
    pickup_location_ref: "locref_pickup",
    dropoff_location_ref: "locref_dropoff",
    timing: { mode: "on_demand" as const },
    passenger_count,
    ...extra,
  },
});

// Exercise the route's real record and pre-dispatch check. Only the API replies
// are synthetic here. The integration test also plays both readbacks.
function draft(data: Record<string, unknown> = {}, initial = prepare(1)) {
  const worker = new NativeProviderRecovery(
    { api: {} as never, signal: new AbortController().signal },
    { voiceSessionId: "session_1" } as never,
    {} as never,
    () => true,
    () => undefined,
    () => undefined,
  );
  function record(
    call: VoiceAgentToolCall,
    id: string,
    fields: Record<string, unknown>,
    override: Partial<VoiceToolExecutionResult> = {},
  ) {
    return worker.recordToolResult(
      call,
      id,
      {
        tool: call.name,
        outcome: "ok",
        correlation_ref: "exec_" + id,
        data: fields,
        ...override,
      },
      false,
    );
  }
  const task = record(initial, "initial", {
    ...binding,
    proposal_ref,
    ...data,
  })!;
  const present = (ref = proposal_ref, id = confirmation_id) =>
    record({ name: "present_confirmation", args: { proposal_ref: ref } }, id, {
      proposal_ref: ref,
      confirmation_id: id,
    });
  const answer = (
    decision: "reject" | "correct" | "confirm" | "unclear" = "reject",
    fields: Record<string, unknown> = {},
    result: Partial<VoiceToolExecutionResult> = {},
  ) =>
    record(
      { name: "respond_to_confirmation", args: { proposal_ref, decision } },
      "answer",
      {
        proposal_ref,
        confirmation_id,
        decision_status: decision === "correct" ? "corrected" : "rejected",
        ...fields,
      },
      result,
    );
  const check = (count = 2, extra: Partial<BookingArgs> = {}) =>
    worker.tasks.rejection(prepare(count, extra), "edit");
  return { worker, task, record, present, answer, check };
}

const blocked = { outcome: "rejected", error_code: "RESOURCE_NOT_ACCESSIBLE" };
describe("a passenger-count correction on the same route", () => {
  it.each(["reject", "correct"] as const)(
    "forwards the edit only after %s",
    (decision) => {
      const f = draft();
      expect(f.check()).toMatchObject(blocked);
      f.present();
      expect(f.check()).toMatchObject(blocked);
      f.answer(decision);
      expect(f.check()).toBeUndefined();
      expect(f.check(1)).toMatchObject(blocked);
      expect(f.check(2, { luggage_count: 1 })).toMatchObject(blocked);
      expect(f.check(2, { task_ref: "task_unknown" })).toMatchObject(blocked);
      expect(f.check(2, { task_ref: "task_rebook_other" })).toMatchObject(
        blocked,
      );
      expect(
        f.worker.tasks.canReusePrepareId(prepare(2), binding.task_ref),
      ).toBe(false);

      f.record(prepare(2), "second", { ...binding, proposal_ref: "prop_next" });
      expect(f.check(3)).toMatchObject(blocked);
      expect(
        f.worker.tasks.rejection(
          {
            name: "present_confirmation",
            args: { proposal_ref },
          },
          "stale",
        )?.error_code,
      ).toBe("PROPOSAL_EXPIRED");
    },
  );

  it.each([
    ["reject", "reject"],
    ["correct", "correct"],
    ["reject", "unclear"],
    ["correct", "unclear"],
  ] as const)(
    "keeps %s when the main session repeats %s after the answer was recorded",
    (decision, repeat) => {
      const f = draft();
      f.present();
      f.answer(decision);
      f.record(
        {
          name: "respond_to_confirmation",
          args: { proposal_ref, decision: repeat },
        },
        "repeat",
        {},
        { outcome: "rejected", error_code: "CONFIRMATION_NOT_ARMED" },
      );
      expect(f.check()).toBeUndefined();
      expect(f.check(1)).toMatchObject(blocked);
    },
  );

  it.each([
    { outcome: "rejected", error_code: "OPERATION_PENDING" },
    { outcome: "pending" },
    { outcome: "unavailable" },
  ] as const)(
    "blocks a correction after an inconclusive repeat %j",
    (result) => {
      const f = draft();
      f.present();
      f.answer("correct");
      expect(f.check()).toBeUndefined();
      f.record(
        {
          name: "respond_to_confirmation",
          args: { proposal_ref, decision: "correct" },
        },
        "repeat",
        {},
        result,
      );
      expect(f.check()).toMatchObject(blocked);
    },
  );

  it("allows omission of the original task reference while keeping the rest of the request", () => {
    const f = draft(
      {},
      prepare(1, { task_ref: binding.task_ref, luggage_count: 1 }),
    );
    f.present();
    f.answer();
    expect(f.check(2, { luggage_count: 1 })).toBeUndefined();
    expect(f.check()).toMatchObject(blocked);
  });

  it.each([
    ["unknown readback", { confirmation_id: "other" }, {}],
    ["another proposal", { proposal_ref: "prop_other" }, {}],
    ["wrong decision", { decision_status: "corrected" }, {}],
    ["unclear result", { decision_status: "unclear" }, {}],
    [
      "replacement abandoned",
      { submitted: false, receipt_status: "rejected" },
      {},
    ],
    ["receipt replay", { idempotent_replay: true }, {}],
    ["wrong execution", {}, { correlation_ref: "exec_other" }],
    ["wrong tool", {}, { tool: "present_confirmation" }],
    ["pending", {}, { outcome: "pending" }],
    ["refused", {}, { outcome: "rejected" }],
    [
      "not armed without an earlier decision",
      {},
      { outcome: "rejected", error_code: "CONFIRMATION_NOT_ARMED", data: {} },
    ],
    ["unavailable", {}, { outcome: "unavailable" }],
  ] as const)(
    "requires a matching decision, refusing %s",
    (_case, fields, result) => {
      const f = draft();
      f.present();
      f.answer("reject", fields, result);
      expect(f.check()).toMatchObject(blocked);
    },
  );

  it("requires the current readback and an explicit answer", () => {
    const f = draft();
    f.answer();
    expect(f.check()).toMatchObject(blocked);
    f.present();
    f.answer("unclear");
    expect(f.check()).toMatchObject(blocked);
    f.answer();
    expect(f.check()).toBeUndefined();
    f.present(proposal_ref, "confirmation_2");
    f.answer();
    expect(f.check()).toMatchObject(blocked);
  });

  it("does not reuse a rejection after another task is presented", () => {
    const f = draft();
    f.present();
    f.answer();
    f.present("prop_other", "confirmation_2");
    expect(f.check()).toMatchObject(blocked);
  });

  it("does not rely on an uncorrelated presentation", () => {
    const f = draft();
    f.record(
      { name: "present_confirmation", args: { proposal_ref } },
      "present",
      { proposal_ref, confirmation_id },
      { correlation_ref: "exec_other" },
    );
    f.answer();
    expect(f.check()).toMatchObject(blocked);
  });

  it.each(["accepted", "pending", "succeeded"] as const)(
    "a later %s operation blocks the correction",
    (status) => {
      const f = draft();
      f.present();
      f.answer("correct");
      f.record(
        {
          name: "get_operation_status",
          args: { operation_ref: binding.operation_ref },
        },
        "status",
        {
          ...binding,
          status,
          ...(status === "succeeded" ? { resource_ref: "order_1" } : {}),
        },
      );
      expect(f.check()).toMatchObject(blocked);
    },
  );

  it.each(["pending", "succeeded"] as const)(
    "cannot retry after a %s confirm",
    (status) => {
      const f = draft();
      f.present();
      f.answer(
        "confirm",
        {},
        status === "pending"
          ? { outcome: "pending", error_code: "OPERATION_PENDING" }
          : {
              data: {
                ...binding,
                booking_ref: "order_1",
                receipt_status: status,
              },
            },
      );
      f.answer();
      expect(f.check()).toMatchObject(blocked);
    },
  );

  it.each([
    { task_ref: "task_rebook_123" },
    { booking_ref: "order_1", replacement_summary: "replacement" },
  ])("excludes replacement previews %j", (data) => {
    const f = draft(data);
    f.present();
    f.answer();
    expect(f.check()).toMatchObject(blocked);
  });

  it("does not bypass another task on the same route", () => {
    const f = draft();
    f.record(prepare(1, { task_ref: "task_other" }), "second", {
      ...binding,
      task_ref: "task_other",
      operation_ref: "op_other",
      proposal_ref: "prop_other",
    });
    f.present();
    f.answer();
    expect(f.check()).toMatchObject({
      ...blocked,
      data: { operation_ref: "op_other" },
    });
  });

  it("drops the decision on recovery and rejects the old proposal", () => {
    const f = draft();
    f.present();
    f.answer();
    f.worker.tasks.beginRecovery([{ ...f.task }]);
    expect(f.check()).toMatchObject(blocked);
    expect(
      f.worker.tasks.rejection(
        {
          name: "respond_to_confirmation",
          args: { proposal_ref, decision: "confirm" },
        },
        "stale",
      )?.error_code,
    ).toBe("PROPOSAL_EXPIRED");
  });
});
