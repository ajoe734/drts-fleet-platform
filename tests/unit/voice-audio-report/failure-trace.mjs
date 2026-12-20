// validateBundle has bound failure.trace and both stages to the first fail.
// Only pass/fail checkpoints exist, so its immediate predecessor is the last
// success even when a stage repeats or the execution later recovers.
export function projectFailureTrace({ failure, execution }) {
  const firstFailureIndex = failure
    ? execution.checkpoints.findIndex(({ result }) => result === "fail")
    : -1;
  return {
    firstFailedStage: failure?.firstFailedStage ?? null,
    lastSuccessfulStage: failure?.lastSuccessfulStage ?? null,
    firstFailedTraceSha256: failure?.trace.sha256 ?? null,
    lastSuccessfulTraceSha256:
      firstFailureIndex > 0
        ? execution.checkpoints[firstFailureIndex - 1].trace.sha256
        : null,
  };
}
