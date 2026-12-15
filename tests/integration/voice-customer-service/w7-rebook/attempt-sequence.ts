import { deepStrictEqual } from "node:assert/strict";
import { isDeepStrictEqual } from "node:util";
import {
  classifyRebookOperations,
  type RebookKeys,
  type RebookRows,
  type assertRebookOperations,
} from "./operation-readback";

export type RebookAttemptObservation = {
  rows: RebookRows;
  expected: Parameters<typeof assertRebookOperations>[2];
};

// The classifier already enforces identity, uniqueness and exact counts in
// each read. Check retention by value because jsonb_agg has no row ordering.
// Only the unbound draft can acquire a result without losing prior evidence.
// A rejection has a terminal command (SD §7.1), a failed confirmation an
// append-only event (V0147). Neither observation grants permission to retry.
function assertRetained(before: RebookRows, after: RebookRows, label: string) {
  const retained = {
    ...before,
    intents: before.intents.filter((intent) => intent.status !== "drafting"),
  };
  for (const table of [
    "orders",
    "receipts",
    "audits",
    "links",
    "events",
    "intents",
  ] as const) {
    for (const row of retained[table]) {
      if (!after[table].some((current) => isDeepStrictEqual(current, row)))
        throw new Error(`${label}: ${table} row lost or changed`);
    }
  }
}

/**
 * VOICE-W7-REBOOK-PG-20261212: use the same pre-confirmation keys for every
 * readRebookOperations(h.read(), keys) after cancellation. Supply expectations
 * from the observed tool responses (including the replay's own booking_ref).
 * The hosted test must separately show the fault and the retry/replay calls.
 */
export function assertRebookAttemptSequence(
  keys: RebookKeys,
  attempts: readonly RebookAttemptObservation[],
) {
  if (attempts.length < 2)
    throw new Error("Expected at least two rebook snapshots");
  const seen = new Set<RebookRows>();
  for (const [index, { rows, expected }] of attempts.entries()) {
    const label = `Rebook attempt ${index + 1}`;
    if (seen.has(rows)) throw new Error(`${label}: reused snapshot`);
    seen.add(rows);
    const outcome = classifyRebookOperations(keys, rows);
    if (outcome.state === "insufficient")
      throw new Error(`${label}: ${outcome.reason}`);
    deepStrictEqual(
      outcome,
      expected,
      `${label}: unexpected operation outcome`,
    );
    const previous = attempts[index - 1];
    if (previous) assertRetained(previous.rows, rows, label);
  }
}
