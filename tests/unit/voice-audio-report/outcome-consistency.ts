// Only reconcile.mjs decides the outcome. Never infer it from formalStatus
// (a media-only success can be not_run), stages or reader diagnostics.
const outcomes = new Set([
  "no_answer",
  "no_audio",
  "timeout",
  "failed",
  "success",
  "not_executed",
  "blocked",
]);

function isHarnessOutcome(value: unknown): value is string {
  return typeof value === "string" && outcomes.has(value);
}

export function projectHarnessOutcome(value: unknown): {
  harnessOutcome?: string;
} {
  return isHarnessOutcome(value) ? { harnessOutcome: value } : {};
}

type History = {
  attempts: { harnessOutcome?: unknown; attemptedAt: string }[];
};

// compareGroup binds unique runs in order. Discard even earlier differences
// if either snapshot lacks a usable outcome later in the sequence.
export function compareBoundOutcomes(
  pair: { audio: History; release: History } | null,
) {
  const unknown = { status: "unknown" } as const;
  if (!pair) return unknown;
  const differences = [];
  for (const [index, left] of pair.audio.attempts.entries()) {
    const right = pair.release.attempts[index];
    if (!left.attemptedAt || left.attemptedAt !== right?.attemptedAt)
      return unknown;
    const audio = left.harnessOutcome;
    const release = right.harnessOutcome;
    if (!isHarnessOutcome(audio) || !isHarnessOutcome(release)) return unknown;
    if (audio !== release) differences.push({ index, audio, release });
  }
  return { status: differences.length ? "mismatch" : "matched", differences };
}
