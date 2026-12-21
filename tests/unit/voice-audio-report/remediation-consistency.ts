// Compare only the routing accepted by reconcileRemediation for this case.
// The release reader binds its projection to its own attempt object; its
// public JSON intentionally contains no remediation or scope identifiers.
type Attempt = {
  formalStatus: string;
  attemptedAt: string;
  remediation?: unknown;
};
type History = { attempts: Attempt[] };
type Routing = {
  layer: string;
  owner: string;
  fixTaskId: string;
  caseSha256: string;
  retestScope: string[];
};
const releaseRouting = new WeakMap<Attempt, Routing | null | undefined>();

function routing(value: unknown, caseId: string): Routing | null | undefined {
  if (value === null) return null;
  if (typeof value !== "object" || Array.isArray(value)) return;
  const row = value as Record<string, unknown>;
  if (
    ![row.layer, row.owner, row.fixTaskId].every(
      (field) => typeof field === "string" && field.length > 0,
    ) ||
    row.owner !== row.fixTaskId ||
    typeof row.caseSha256 !== "string" ||
    !/^[a-f0-9]{64}$/.test(row.caseSha256) ||
    !Array.isArray(row.retestScope) ||
    !row.retestScope.length ||
    !row.retestScope.every(
      (id: unknown) => typeof id === "string" && id.length > 0,
    ) ||
    new Set(row.retestScope).size !== row.retestScope.length ||
    !row.retestScope.includes(caseId)
  )
    return;
  return {
    layer: row.layer as string,
    owner: row.owner as string,
    fixTaskId: row.fixTaskId as string,
    caseSha256: row.caseSha256,
    retestScope: [...row.retestScope],
  };
}

export function bindReleaseRemediation<T extends Attempt>(
  projected: T,
  verified: unknown,
  caseId: string,
): T {
  releaseRouting.set(projected, routing(verified, caseId));
  return projected;
}

// A missing claim on a failed or blocked attempt is missing evidence, not a
// routing decision. A success or not-run attempt carries no routing obligation.
export function compareBoundRemediation(
  pair: { audio: History; release: History } | null,
  caseId: string,
) {
  const unknown = { status: "unknown" } as const;
  if (!pair) return unknown;
  const left = pair.audio.attempts;
  const right = pair.release.attempts;
  if (!left.length || left.length !== right.length) return unknown;
  const differences: { index: number; fields: string[] }[] = [];
  let previous = "";
  let applicable = 0;
  for (const [index, audio] of left.entries()) {
    const release = right[index]!;
    if (
      typeof audio.attemptedAt !== "string" ||
      audio.attemptedAt <= previous ||
      audio.attemptedAt !== release.attemptedAt ||
      audio.formalStatus !== release.formalStatus
    )
      return unknown;
    previous = audio.attemptedAt;
    const required =
      audio.formalStatus === "failed" || audio.formalStatus === "blocked";
    if (!required) {
      if (audio.remediation !== null || releaseRouting.get(release) !== null)
        return unknown;
      continue;
    }
    applicable++;
    const a = routing(audio.remediation, caseId);
    const b = releaseRouting.get(release);
    // A bound run alone cannot establish that both readers diagnosed the
    // same failure record. Never publish case digests or call a mismatch in
    // routing when the verified case identity differs or is unavailable.
    if (!a || !b || a.caseSha256 !== b.caseSha256) return unknown;
    const fields = [
      ...(a.layer === b.layer ? [] : ["layer"]),
      ...(a.owner === b.owner ? [] : ["owner"]),
      ...(a.fixTaskId === b.fixTaskId ? [] : ["fix_task"]),
      ...(a.retestScope.length === b.retestScope.length &&
      a.retestScope.every((id) => b.retestScope.includes(id))
        ? []
        : ["retest_scope"]),
    ];
    if (fields.length) differences.push({ index, fields });
  }
  return applicable
    ? { status: differences.length ? "mismatch" : "matched", differences }
    : { status: "not_applicable" };
}
