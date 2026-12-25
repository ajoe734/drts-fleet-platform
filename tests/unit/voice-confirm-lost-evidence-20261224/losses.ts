import {
  judged,
  turnComplete,
} from "../voice-confirm-reject-misheard-20261223/harness";

export const REASK = "CONFIRMATION_ANSWER_DISCARDED";

/** Provider messages after toolCall(confirm) that end the judgment. */
export const LOSSES: [string, object[]][] = [
  ["a second toolCall", [judged("reject", undefined, "d2")]],
  ["toolCallCancellation", [{ toolCallCancellation: { ids: ["d1"] } }]],
  ["interrupted", [{ serverContent: { interrupted: true } }]],
  ["goAway", [{ goAway: { timeLeft: "1s" } }]],
  ["two turnComplete", [turnComplete, turnComplete]],
];
