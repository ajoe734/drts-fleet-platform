import { deepStrictEqual, ok, strictEqual } from "node:assert/strict";
import {
  type VoiceOperationReceiptView,
  voiceOperationReceiptViewSchema,
} from "@drts/contracts";
import {
  assertRebookAttemptSequence,
  type RebookAttemptObservation,
} from "./attempt-sequence";
import {
  classifyRebookOperations,
  type RebookKeys,
  type RebookRows,
} from "./operation-readback";

type Outcome = RebookAttemptObservation["expected"];
type Snapshot = {
  rows: RebookRows;
  cancellation: VoiceOperationReceiptView | null;
  replacement: VoiceOperationReceiptView | null;
  expected?: Outcome;
};
export type RebookProjectionObservation = Snapshot & RebookAttemptObservation;

const projectionFields = [
  "operationRef",
  "effect",
  "state",
  "resourceRef",
] as const;

function assertReceipt(
  label: string,
  view: VoiceOperationReceiptView | null,
  expected: Pick<VoiceOperationReceiptView, (typeof projectionFields)[number]>,
  command?: RebookRows["receipts"][number],
) {
  ok(view, `${label}: missing receipt`);
  ok(
    voiceOperationReceiptViewSchema.safeParse(view).success,
    `${label}: invalid receipt`,
  );
  for (const field of projectionFields)
    strictEqual(view[field], expected[field], `${label}: ${field}`);
  strictEqual(
    view.resourceType,
    expected.resourceRef === null ? null : "order",
    `${label}: resourceType`,
  );
  strictEqual(view.pendingReason ?? null, null, `${label}: pendingReason`);
  strictEqual(
    view.rejectionCode ?? null,
    command?.error_code ?? null,
    `${label}: rejectionCode`,
  );
  strictEqual(
    view.receiptVersion,
    command?.result_version ?? 1,
    `${label}: receiptVersion`,
  );
  const actionKey = command
    ? [
        command.brand_id,
        command.call_id,
        command.intent_id,
        command.action,
      ].join(":")
    : expected.operationRef;
  strictEqual(view.actionKey, actionKey, `${label}: actionKey`);
}

function assertPair(
  keys: RebookKeys,
  { rows, cancellation, replacement }: Snapshot,
  outcome: Outcome,
  label: string,
) {
  // The classifier requires a committed cancellation. Its view comes from
  // that intent alone. The old order's command belongs to its creation.
  assertReceipt(`${label} cancellation`, cancellation, {
    operationRef: keys.cancellation.operationRef,
    effect: "cancel_booking",
    state: "succeeded",
    resourceRef: keys.originalOrderId,
  });
  if (outcome.state === "drafting") {
    strictEqual(
      replacement,
      null,
      `${label} drafting replacement has a receipt`,
    );
    return;
  }

  // A failed application event has no command rejection code in the view.
  assertReceipt(
    `${label} replacement`,
    replacement,
    {
      operationRef: keys.replacement.operationRef,
      effect: "create_booking",
      state:
        outcome.state === "failed" && outcome.source === "command_receipt"
          ? "rejected"
          : outcome.state,
      resourceRef: outcome.state === "succeeded" ? outcome.orderId : null,
    },
    rows.receipts.find((r) => r.intent_id === keys.replacement.intentId),
  );
}

/**
 * VOICE-W7-REBOOK-PG-20261212: after cancellation, pair each fresh
 * readRebookOperations(h.read(), keys) with both findOperationReceiptByExecutionRef
 * results. For retry/replay pass chronological observations with each tool
 * response's independent expected outcome, including its own booking_ref.
 */
export function assertRebookOperationProjections(
  keys: RebookKeys,
  input: Snapshot | readonly RebookProjectionObservation[],
) {
  if ("rows" in input) {
    const outcome = classifyRebookOperations(keys, input.rows);
    if (outcome.state === "insufficient")
      throw new Error(`Rebook: ${outcome.reason}`);
    if (input.expected !== undefined)
      deepStrictEqual(
        outcome,
        input.expected,
        "Rebook: unexpected operation outcome",
      );
    assertPair(keys, input, outcome, "Rebook");
    return;
  }

  // The sequence assertion classifies every snapshot, checks its expected
  // outcome and verifies retention before we compare the two public views.
  assertRebookAttemptSequence(keys, input);
  for (const [index, attempt] of input.entries()) {
    const label = `Rebook attempt ${index + 1}`;
    assertPair(keys, attempt, attempt.expected, label);
    // mapOperationReceiptRow takes updatedAt from the committed intent
    // or command. Reconnect and replay must leave both receipts intact.
    // A rolled-back draft has no replacement receipt until the retry.
    const previous: Snapshot | undefined = input[index - 1];
    if (!previous) continue;
    for (const role of ["cancellation", "replacement"] as const) {
      if (previous[role])
        deepStrictEqual(
          attempt[role],
          previous[role],
          `${label}: ${role} receipt changed`,
        );
    }
  }
}
