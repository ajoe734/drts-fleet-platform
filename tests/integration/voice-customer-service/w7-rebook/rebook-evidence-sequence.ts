import { deepStrictEqual, ok, strictEqual } from "node:assert/strict";
import {
  voiceToolExecutionResultSchema,
  type VoiceToolExecutionResult,
} from "@drts/contracts";
import { assertRebookAttemptSequence } from "./attempt-sequence";
import {
  assertRebookConfirmationSequence,
  type RebookConfirmationKeys,
  type RebookConfirmationObservation,
  type RebookConfirmationRows,
} from "./confirmation-readback";
import {
  assertRebookFollowupSequence,
  type RebookFollowupObservation,
} from "./followup-readback";
import {
  assertReplacementRequirements,
  captureReplacementPlan,
  type readReplacementSnapshot,
  type ReplacementObservation,
} from "./replacement-requirements";

type Prepared = Parameters<typeof captureReplacementPlan>[1] & {
  proposalId: string;
};

/** Capture the verified prepare_booking proposal before either answer. Keep
 * its seal to compare with the later presentation, even on a refusal. */
export function captureRebookEvidencePlan(
  keys: RebookConfirmationKeys,
  proposal: Prepared,
  callerPhone: string | null,
) {
  const plan = captureReplacementPlan(keys, proposal, callerPhone);
  strictEqual(plan.taskRef, keys.taskRef, "prepared task");
  const binding = proposal.payload.rebook as Record<string, unknown>;
  strictEqual(binding.attemptRef, keys.attemptRef, "prepared attempt");
  strictEqual(
    binding.originalVersion,
    keys.originalVersion,
    "prepared version",
  );
  strictEqual(binding.lease, keys.leaseEpoch, "prepared lease");
  return Object.freeze({
    ...plan,
    keys: {
      ...plan.keys,
      taskRef: plan.taskRef,
      attemptRef: keys.attemptRef,
      originalVersion: keys.originalVersion,
      leaseEpoch: keys.leaseEpoch,
    },
    proposalId: proposal.proposalId,
    payloadHash: proposal.payloadHash,
  });
}

type Command = RebookFollowupObservation &
  RebookConfirmationObservation & {
    entry: "sync" | "lost_ack";
    beforeSyncOf?: never;
    response: VoiceToolExecutionResult | null;
    readback:
      | (Awaited<ReturnType<typeof readReplacementSnapshot>> & {
          executionRef: string;
        })
      | null;
  };

export type RebookEvidenceObservation =
  | Command
  | (RebookFollowupObservation & {
      entry: "read";
      // If the command settled but tracking has not yet been synced, name
      // that command's trusted executionRef. Otherwise read the last result.
      beforeSyncOf?: string;
      confirmationRows?: never;
      response?: never;
      readback?: never;
    });

function assertResponse(
  keys: RebookConfirmationKeys,
  { response, executionRef, expected, rows }: Command,
  replay: boolean,
) {
  if (expected.state === "drafting") {
    ok(response === null, "unexpected response after rollback");
    return;
  }
  ok(
    response && voiceToolExecutionResultSchema.safeParse(response).success,
    "missing or invalid confirmation response",
  );
  strictEqual(response.tool, "respond_to_confirmation", "confirmation tool");
  strictEqual(response.correlation_ref, executionRef, "response execution");
  const { data } = response;
  strictEqual(
    data.operation_ref,
    keys.replacement.operationRef,
    "response operation",
  );
  if (expected.state === "succeeded" || "task_ref" in data)
    strictEqual(data.task_ref, keys.taskRef, "response task");
  strictEqual(data.effect, "create_booking", "response effect");
  strictEqual(data.receipt_status, expected.state, "response receipt");
  // #3887 records the original projection. buildRecoveredReceiptProjection
  // returns the same identity, but marks a replay and reports receipt state.
  if (!replay)
    deepStrictEqual(
      rows.events[0]?.public_projection,
      data,
      "recorded response",
    );
  if (expected.state === "failed") {
    strictEqual(response.outcome, "rejected", "business refusal");
    strictEqual(response.error_code, expected.errorCode, "refusal code");
    strictEqual(
      data.original_booking_ref,
      keys.originalOrderId,
      "refused booking",
    );
    strictEqual(
      data.cancellation_operation_ref,
      keys.cancellation.operationRef,
      "refused cancellation",
    );
    strictEqual(data.original_status, "cancelled", "refused original status");
    ok(data.booking_ref == null, "refusal returned a new booking");
    return;
  }
  strictEqual(response.outcome, "ok", "successful confirmation");
  strictEqual(response.error_code, undefined, "success with an error");
  strictEqual(data.status, replay ? "succeeded" : "created", "response status");
  strictEqual(data.booking_ref, expected.orderId, "response booking_ref");
  strictEqual(
    data.idempotent_replay,
    replay ? true : undefined,
    "unexpected replay",
  );
}

/**
 * VOICE-W7-REBOOK-PG-20261212, w7-r03-rebook.integration.test.ts:
 * use captureRebookConfirmation for both presentations and read the armed
 * replacement before answering it. For each call retain the trusted executionRef,
 * actual response (null for the injected throw), independent expected outcome,
 * both receipt views, readRebookFollowupSnapshot and readRebookConfirmations.
 * On success attach { executionRef, ...await readReplacementSnapshot(...) }
 * immediately, before the next call. lost_ack is the follow-up COMMIT recovery.
 * Insert extra reads in place with entry "read". Use beforeSyncOf for #4191's
 * interval between the order transaction and its tracking write. The hosted
 * test must still demonstrate the fault and actual calls.
 */
export function assertRebookEvidenceSequence(
  plan: ReturnType<typeof captureRebookEvidencePlan>,
  pair: Parameters<typeof assertRebookConfirmationSequence>[1],
  armed: RebookConfirmationRows,
  observations: readonly RebookEvidenceObservation[],
) {
  const { keys } = plan;
  const { proposal } = pair.replacement;
  strictEqual(proposal.proposal_id, plan.proposalId, "prepared proposal");
  strictEqual(proposal.payload_hash, plan.payloadHash, "prepared payload");
  assertRebookFollowupSequence(keys, observations);

  const commands = observations.filter(
    (step): step is Command => step.entry !== "read",
  );
  assertRebookConfirmationSequence(keys, pair, armed, commands);

  let nextCommand = 0;
  const successes: ReplacementObservation[] = [];
  const executions = new Set<string>();
  const snapshots = new Set(observations.map(({ rows }) => rows));
  for (const observation of observations) {
    const { expected, executionRef } = observation;
    if (observation.entry === "read") {
      ok(
        !(
          "confirmationRows" in observation ||
          "response" in observation ||
          "readback" in observation
        ),
        "command evidence on a follow-up read",
      );
      const { beforeSyncOf } = observation;
      const command =
        commands[beforeSyncOf === undefined ? nextCommand - 1 : nextCommand];
      ok(command, "read without adjacent command");
      if (beforeSyncOf !== undefined)
        strictEqual(
          beforeSyncOf,
          command.executionRef,
          "read before wrong sync",
        );
      deepStrictEqual(
        expected,
        command.expected,
        "read without matching command",
      );
      continue;
    }

    ok(
      (observation.entry === "sync" || observation.entry === "lost_ack") &&
        !("beforeSyncOf" in observation),
      "invalid command entry",
    );
    ok(
      executionRef?.trim() &&
        executionRef.trim() === executionRef &&
        !executions.has(executionRef),
      "missing or repeated command execution",
    );
    executions.add(executionRef);
    nextCommand++;
    assertResponse(keys, observation, successes.length > 0);
    const { readback } = observation;
    if (expected.state !== "succeeded") {
      ok(readback === null, "unexpected replacement readback");
      continue;
    }
    ok(readback?.rows && readback.detail, "missing replacement readback");
    strictEqual(
      readback.executionRef,
      executionRef,
      "replacement readback execution",
    );
    ok(!snapshots.has(readback.rows), "reused replacement snapshot");
    snapshots.add(readback.rows);
    // #4191 and #4197 read operations on separate checkouts. Both must
    // describe this same commit, including command IDs, in any SQL row order.
    assertRebookAttemptSequence(keys, [
      observation,
      { rows: readback.rows, expected },
    ]);
    const { rows, cancellation, replacement } = observation;
    successes.push({
      rows,
      expected,
      cancellation,
      replacement,
      detail: readback.detail,
    });
  }

  if (successes.length) assertReplacementRequirements(plan, successes);
}
