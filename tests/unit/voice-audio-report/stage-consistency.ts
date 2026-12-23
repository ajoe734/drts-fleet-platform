import { createRequire } from "node:module";

const { STAGES } = createRequire(import.meta.url)(
  "../../e2e/voice-audio/evidence/format.mjs",
) as { STAGES: readonly string[] };

export type StageFields = {
  firstFailedStage?: unknown;
  lastSuccessfulStage?: unknown;
};

function isStage(value: unknown): value is string {
  return typeof value === "string" && STAGES.includes(value);
}

// Only consume projectFailureTrace's two stage fields. A blocked attempt
// can have a failed checkpoint or no execution at all. Its blocker stage
// does not stand in for a checkpoint.
export function projectStages({
  firstFailedStage,
  lastSuccessfulStage,
  formalStatus,
}: StageFields & { formalStatus: string }) {
  if (firstFailedStage === null) {
    if (
      lastSuccessfulStage !== null ||
      !["passed", "not_run", "blocked"].includes(formalStatus)
    )
      return;
  } else if (
    (formalStatus !== "failed" && formalStatus !== "blocked") ||
    !isStage(firstFailedStage) ||
    !(lastSuccessfulStage === null || isStage(lastSuccessfulStage))
  )
    return;
  return { firstFailedStage, lastSuccessfulStage };
}

type History = {
  attempts: (StageFields & { formalStatus: string; attemptedAt: string })[];
};

// compareGroup already binds complete, unique runs in order. A missing
// projection or time drift invalidates the entire group's comparison.
export function compareBoundStages(
  pair: { audio: History; release: History } | null,
) {
  const unknown = { status: "unknown" } as const;
  if (!pair) return unknown;
  const differences = [];
  let previous = "";
  for (const [index, left] of pair.audio.attempts.entries()) {
    const right = pair.release.attempts[index];
    if (
      !right ||
      typeof left.attemptedAt !== "string" ||
      left.attemptedAt <= previous ||
      left.attemptedAt !== right.attemptedAt
    )
      return unknown;
    previous = left.attemptedAt;
    const audio = projectStages(left);
    const release = projectStages(right);
    if (!audio || !release) return unknown;
    if (
      audio.firstFailedStage !== release.firstFailedStage ||
      audio.lastSuccessfulStage !== release.lastSuccessfulStage
    )
      differences.push({ index, audio, release });
  }
  return { status: differences.length ? "mismatch" : "matched", differences };
}
