import { profileSha256 } from "../voice-release-evidence/run-coverage";

// The only source of these fields is projectRunCost, once per accepted run.
// Do not expand by case or infer a budget decision from the subtotal.
type RunCost = {
  runIdHash: string;
  attemptedAt: string;
  billedUsdMicros: number;
  costCeilingUsdMicros: number;
  casesWithUnverifiedUsage: number;
  budgetExceeded: boolean;
  budgetVerified: boolean;
};

export type CostScope = {
  candidateSha: string;
  profile: string;
  scopeSha256: string;
  runCosts: RunCost[];
};

const fields = [
  "billedUsdMicros",
  "costCeilingUsdMicros",
  "casesWithUnverifiedUsage",
  "budgetExceeded",
  "budgetVerified",
] as const;

function validCost(cost: RunCost) {
  return (
    [
      cost.billedUsdMicros,
      cost.costCeilingUsdMicros,
      cost.casesWithUnverifiedUsage,
    ].every((n) => Number.isSafeInteger(n) && n >= 0) &&
    typeof cost.budgetExceeded === "boolean" &&
    typeof cost.budgetVerified === "boolean" &&
    !(
      cost.budgetVerified &&
      (cost.budgetExceeded || cost.casesWithUnverifiedUsage > 0)
    )
  );
}

type Group = {
  candidateSha: string;
  profileSha256: string;
  scopeSha256: string;
  audio?: Map<string, RunCost>;
  release?: Map<string, RunCost>;
};

function collect(
  groups: Map<string, Group>,
  scopes: CostScope[],
  side: "audio" | "release",
) {
  // recordAttempt enforces uniqueness across the whole snapshot, including
  // different scopes. Never keep just the last occurrence of a collision.
  const seen = new Set<string>();
  for (const scope of scopes) {
    if (
      !scope ||
      typeof scope.candidateSha !== "string" ||
      !/^[a-f0-9]{40}$/.test(scope.candidateSha) ||
      typeof scope.scopeSha256 !== "string" ||
      !/^[a-f0-9]{64}$/.test(scope.scopeSha256) ||
      typeof scope.profile !== "string" ||
      !scope.profile ||
      !Array.isArray(scope.runCosts) ||
      !scope.runCosts.length
    )
      return "invalid_" + side + "_scope";
    const identity = {
      candidateSha: scope.candidateSha,
      profileSha256: profileSha256(scope.profile),
      scopeSha256: scope.scopeSha256,
    };
    const key = JSON.stringify(identity);
    const group: Group = groups.get(key) ?? identity;
    if (group[side]) return "duplicate_" + side + "_scope";
    const runs = new Map<string, RunCost>();
    for (const cost of scope.runCosts) {
      if (
        !cost ||
        typeof cost.runIdHash !== "string" ||
        !/^[a-f0-9]{64}$/.test(cost.runIdHash) ||
        typeof cost.attemptedAt !== "string" ||
        !cost.attemptedAt ||
        !validCost(cost)
      )
        return "invalid_" + side + "_cost";
      if (seen.has(cost.runIdHash)) return "duplicate_" + side + "_run";
      seen.add(cost.runIdHash);
      runs.set(cost.runIdHash, cost);
    }
    group[side] = runs;
    groups.set(key, group);
  }
}

function summarize(statuses: string[]) {
  if (statuses.includes("mismatch")) return "mismatch";
  return statuses.length && statuses.every((s) => s === "matched")
    ? "matched"
    : "unknown";
}

function compareGroup({ audio, release, ...identity }: Group) {
  // Time is a cross-check, never an identifier. Break ties deterministically
  // for disjoint cases run at the same instant. Publish only the ordinal.
  const ids = new Set([...(audio?.keys() ?? []), ...(release?.keys() ?? [])]);
  const time = (id: string) =>
    (audio?.get(id) ?? release!.get(id)!).attemptedAt;
  const runs = [...ids]
    .sort((a, b) => time(a).localeCompare(time(b)) || a.localeCompare(b))
    .map((id, index) => {
      const a = audio?.get(id);
      const b = release?.get(id);
      const gap = !a
        ? "missing_audio_run"
        : !b
          ? "missing_release_run"
          : a.attemptedAt !== b.attemptedAt
            ? "attempt_time_mismatch"
            : null;
      if (gap || !a || !b)
        return { index, status: "unknown", gap, budgetVerified: false };
      const differences = fields.filter((field) => a[field] !== b[field]);
      return {
        index,
        status: differences.length ? "mismatch" : "matched",
        fields: differences,
        budgetVerified: !differences.length && a.budgetVerified,
      };
    });
  return { ...identity, status: summarize(runs.map((r) => r.status)), runs };
}

export function compareRunCosts(
  audio: CostScope[],
  release: CostScope[] | undefined,
  audioError: boolean,
  releaseRejected: boolean,
) {
  const gaps: string[] = [];
  if (audioError || !Array.isArray(audio)) gaps.push("audio_input_error");
  if (!Array.isArray(release)) gaps.push("release_input_error");
  if (releaseRejected) gaps.push("release_audio_rejected");
  const byScope = new Map<string, Group>();
  if (!gaps.length && release) {
    for (const gap of [
      collect(byScope, audio, "audio"),
      collect(byScope, release, "release"),
    ])
      if (gap) gaps.push(gap);
    if (!byScope.size && !gaps.length) gaps.push("no_run_costs");
  }
  const groups = gaps.length
    ? []
    : [...byScope.keys()].sort().map((key) => compareGroup(byScope.get(key)!));
  return { status: summarize(groups.map((g) => g.status)), gaps, groups };
}
