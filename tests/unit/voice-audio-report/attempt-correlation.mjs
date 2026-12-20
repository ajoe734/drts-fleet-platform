const OPTIONAL_HASHES = ["callIdHash", "channelIdHash", "workerSessionIdHash"];

// validateBundle binds the record to the run and checks each supplied hash.
// A planned case has a run even when execution never started. Only execution
// supplies attempt identities, never observed media or another case's data.
export function projectAttemptCorrelation(record) {
  const { runIdHash, execution } = record;
  if (!execution)
    return { runIdHash, correlation: null, missingCorrelation: false };

  const source = execution.correlation;
  const correlation = { attemptIdHash: source.attemptIdHash };
  let missingCorrelation = false;
  for (const key of OPTIONAL_HASHES) {
    if (Object.hasOwn(source, key)) correlation[key] = source[key];
    else missingCorrelation = true;
  }
  return { runIdHash, correlation, missingCorrelation };
}
