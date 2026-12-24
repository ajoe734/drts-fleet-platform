import type {
  VoiceAgentToolCall,
  VoiceProposalEffect,
  VoiceToolExecutionResult,
} from "@drts/contracts";
import {
  fakeApi,
  PROPOSAL,
  type ToolRequest,
} from "../voice-silent-call-guard-20261224/harness";

export type Decision = "confirm" | "reject" | "correct" | "unclear";

/** The tool that prepares each effect. */
export const PREPARE = {
  create_booking: [
    "prepare_booking",
    {
      pickup_location_ref: "loc_a",
      dropoff_location_ref: "loc_b",
      timing: { mode: "on_demand" },
      passenger_count: 1,
    },
  ],
  change_booking: [
    "prepare_booking_change",
    { booking_ref: "ORD-1", changes: { passenger_count: 2 } },
  ],
  cancel_booking: ["prepare_booking_cancellation", { booking_ref: "ORD-1" }],
  schedule_callback: [
    "prepare_callback",
    {
      contact_ref: "contact_1",
      callback_window: "明天上午",
      pending_goal: "synthetic",
    },
  ],
  create_customer_case: [
    "prepare_customer_case",
    { mode: "create", category: "lost_property", description: "synthetic" },
  ],
} as const satisfies Partial<
  Record<VoiceProposalEffect, readonly [VoiceAgentToolCall["name"], object]>
>;
export type Effect = keyof typeof PREPARE;

export const LOST = {
  /** The connection breaks. */
  dropped: () => {
    throw new Error("socket hang up");
  },
  /** The caller speaks before the reply arrives. */
  overtaken: () => new Promise<never>(() => undefined),
};

/** An API that can lose the reply to an answer. Once the request is stored it
 * reads the receipt for a yes or an unclear answer, and refuses any other, as
 * `api-receipt.test.ts` proves. */
export function storingApi(
  effect: Effect = "create_booking",
  proposalRef = PROPOSAL,
) {
  const state = {
    /** The next confirm with evidence is stored. */
    accepts: true,
    stored: 0,
    receiptStatus: "succeeded",
    /** Replaces the reply to the next answers, in order. */
    replies: [] as (
      | (() => VoiceToolExecutionResult | Promise<VoiceToolExecutionResult>)
      | undefined
    )[],
    prepared: 0,
  };
  const ok = (data: Record<string, unknown>): VoiceToolExecutionResult => {
    const { toolCall, context } = backend.calls.at(-1)!;
    return {
      tool: toolCall.name,
      outcome: "ok",
      correlation_ref: context.executionRef,
      data,
    };
  };
  const refs = (n: number) => ({
    task_ref: `task_${effect}_${n}`,
    operation_ref: `op_${n}`,
    effect,
  });
  const backend = fakeApi((toolCall) => {
    if (toolCall.name === PREPARE[effect][0]) {
      const n = ++state.prepared;
      return ok({
        ...refs(n),
        proposal_ref: n === 1 ? proposalRef : `prop_${n}`,
      });
    }
    if (toolCall.name !== "respond_to_confirmation") return undefined;
    const { context } = backend.calls.at(-1)!;
    const first =
      state.accepts &&
      !state.stored &&
      toolCall.args.decision === "confirm" &&
      !!context.confirmationUtterance;
    if (first) state.stored++;
    const reply = state.replies.shift();
    if (reply) return reply();
    // Without a stored request the double of the harness decides.
    if (!state.stored || toolCall.args.proposal_ref !== proposalRef)
      return undefined;
    if (["reject", "correct"].includes(toolCall.args.decision))
      return {
        ...ok({}),
        outcome: "rejected",
        error_code: "CONFIRMATION_NOT_ARMED",
        error_message: "This proposal was already submitted.",
      };
    return ok({
      ...refs(1),
      receipt_status: state.receiptStatus,
      booking_ref: "ORD-1",
      ...(first ? {} : { idempotent_replay: true }),
    });
  });
  const { api } = backend;
  // The HTTP client gives up as soon as the worker does.
  const execute = api.executeToolCall.bind(api);
  api.executeToolCall = (sid, token, request, signal) =>
    Promise.race([
      execute(sid, token, request),
      new Promise<never>((_, reject) => {
        const abort = () => reject(signal!.reason as Error);
        if (signal?.aborted) abort();
        else signal?.addEventListener("abort", abort, { once: true });
      }),
    ]);
  // The dialogue is saved for a new connection, as in production.
  const read = api.getDialogueSnapshotRestoration.bind(api);
  type Saved = NonNullable<Awaited<ReturnType<typeof read>>["snapshot"]>;
  let saved: Saved | undefined;
  api.getDialogueSnapshotRestoration = async (...args) => {
    const restored = await read(...args);
    return { ...restored, snapshot: saved ?? restored.snapshot };
  };
  api.persistDialogueSnapshot = async (_sid, _token, input) => {
    const { snapshot } = await read(_sid, _token);
    const { expectedSessionVersion: sessionVersion, ...rest } = input;
    saved = { ...snapshot!, ...rest, sessionVersion } as Saved;
    return { snapshot: saved, deduped: false };
  };
  return {
    ...backend,
    answered: state,
    savedTask: () =>
      saved?.content.tasks?.find(({ taskRef }) => taskRef === refs(1).task_ref),
  };
}

const answersIn = (calls: readonly ToolRequest[]) =>
  calls.flatMap(({ toolCall, context }) =>
    toolCall.name === "respond_to_confirmation"
      ? [{ decision: toolCall.args.decision, context }]
      : [],
  );
/** What reached the API: the decision, and whether it could be accepted. */
export const answers = (calls: readonly ToolRequest[]) =>
  answersIn(calls).map(
    ({ decision, context }) =>
      `${decision}${context.confirmationUtterance ? " with evidence" : ""}`,
  );
/** Requests which only ask for a receipt. */
export const lookups = (calls: readonly ToolRequest[]) =>
  answersIn(calls).filter(({ context }) =>
    context.executionRef.startsWith("exec_receipt_"),
  );
