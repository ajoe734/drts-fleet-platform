const fields = [
  ["attemptIdHash", "attempt"],
  ["callIdHash", "call"],
  ["channelIdHash", "channel"],
  ["workerSessionIdHash", "worker_session"],
] as const;

type Field = (typeof fields)[number][1];
type Attempt = {
  attemptedAt: string;
  harnessOutcome?: unknown;
  correlation?: unknown;
};
type History = { attempts: Attempt[] };

// recordAttempt has already validated the bundle. Require the complete
// projectAttemptCorrelation projection, never fill holes from observed data.
function identity(value: unknown) {
  if (value === null) return null;
  if (typeof value !== "object" || Array.isArray(value)) return;
  const values: string[] = [];
  for (const [key] of fields) {
    if (!Object.hasOwn(value, key)) return;
    const hash = (value as Record<string, unknown>)[key];
    if (typeof hash !== "string" || !/^[a-f0-9]{64}$/.test(hash)) return;
    values.push(hash);
  }
  return values;
}

// Bind only to this reader's exact projected attempt. No global lookup by
// run, no serializable token, and no trust in fields added to public JSON.
const identities = new WeakMap<Attempt, ReturnType<typeof identity>>();

export function bindReleaseExecution<T extends Attempt>(
  projected: T,
  correlation: unknown,
): T {
  identities.set(projected, identity(correlation));
  return projected;
}

function unexecuted(attempt: Attempt) {
  return (
    attempt.harnessOutcome === "not_executed" ||
    attempt.harnessOutcome === "blocked"
  );
}

// compareGroup supplies complete, unique runs in order. Missing evidence
// anywhere invalidates the comparison, including any earlier differences.
export function compareBoundExecutions(
  pair: { audio: History; release: History } | null,
) {
  const unknown = { status: "unknown" } as const;
  if (!pair) return unknown;
  const left = pair.audio.attempts;
  const right = pair.release.attempts;
  if (!left.length || left.length !== right.length) return unknown;
  const differences: { index: number; fields: Field[] }[] = [];
  let previous = "";
  let skipped = 0;
  for (const [index, audio] of left.entries()) {
    const release = right[index]!;
    if (
      typeof audio.attemptedAt !== "string" ||
      audio.attemptedAt <= previous ||
      audio.attemptedAt !== release.attemptedAt
    )
      return unknown;
    previous = audio.attemptedAt;
    const a = identity(audio.correlation);
    const b = identities.get(release);
    if (a === null && b === null && unexecuted(audio) && unexecuted(release)) {
      skipped++;
      continue;
    }
    if (
      !a ||
      !b ||
      audio.harnessOutcome === "not_executed" ||
      release.harnessOutcome === "not_executed"
    )
      return unknown;
    const changed = fields.flatMap(([, field], i) =>
      a[i] === b[i] ? [] : [field],
    );
    if (changed.length) differences.push({ index, fields: changed });
  }
  if (skipped === left.length) return { status: "not_applicable" } as const;
  if (skipped && !differences.length) return unknown;
  return { status: differences.length ? "mismatch" : "matched", differences };
}
