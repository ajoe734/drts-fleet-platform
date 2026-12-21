import { expect, it } from "vitest";
import { compareRunCosts, type CostScope } from "./cost-consistency";

const run = {
  runIdHash: "c".repeat(64),
  attemptedAt: "2026-12-14T01:00:00.000Z",
  billedUsdMicros: 0,
  costCeilingUsdMicros: 200,
  casesWithUnverifiedUsage: 0,
  budgetExceeded: false,
  budgetVerified: false,
};
const scope: CostScope = {
  candidateSha: "a".repeat(40),
  profile: "private-fixture",
  scopeSha256: "b".repeat(64),
  runCosts: [run],
};
const retry = {
  ...run,
  runIdHash: "d".repeat(64),
  attemptedAt: "2026-12-14T02:00:00.000Z",
  billedUsdMicros: 200,
  budgetVerified: true,
};

function compare(audio: CostScope[], release: CostScope[]) {
  return compareRunCosts(audio, release, false, false);
}

// Projection drift with identity held fixed. In a real bundle the ceiling
// itself is pinned by scopeSha256 and an edit changes the scope too.
it.each([
  ["billedUsdMicros", 1],
  ["costCeilingUsdMicros", 201],
  ["casesWithUnverifiedUsage", 1],
  ["budgetExceeded", true],
  ["budgetVerified", true],
] as const)("reports only %s on the affected run", (field, value) => {
  const a = [{ ...scope, runCosts: [run, retry] }];
  const b = [{ ...scope, runCosts: [retry, { ...run, [field]: value }] }];
  const result = compare(a, b);
  expect(compare(b, a)).toEqual(result);
  expect(result).toMatchObject({
    status: "mismatch",
    gaps: [],
    groups: [
      {
        status: "mismatch",
        runs: [
          {
            index: 0,
            status: "mismatch",
            fields: [field],
            budgetVerified: false,
          },
          { index: 1, status: "matched", fields: [], budgetVerified: true },
        ],
      },
    ],
  });
});

it("keeps a validator veto even with complete usage, zero cost and no excess", () => {
  const result = compare([scope], [scope]);
  expect(result.groups[0]!.runs).toEqual([
    { index: 0, status: "matched", fields: [], budgetVerified: false },
  ]);
});

it("binds equal times by run and gives stable indices across input permutations", () => {
  const other = { ...retry, attemptedAt: run.attemptedAt };
  const a = { ...scope, runCosts: [run, other] };
  const b = { ...scope, runCosts: [{ ...other, billedUsdMicros: 199 }, run] };
  const first = compare([a], [b]);
  expect(first.groups[0]!.runs).toMatchObject([
    { index: 0, status: "matched" },
    { index: 1, status: "mismatch", fields: ["billedUsdMicros"] },
  ]);
  a.runCosts.reverse();
  b.runCosts.reverse();
  expect(compare([a], [b])).toEqual(first);
});

it.each([
  { candidateSha: "e".repeat(40) },
  { profile: "foreign-profile" },
  { scopeSha256: "f".repeat(64) },
  { runCosts: [{ ...run, runIdHash: retry.runIdHash }] },
])("does not pair across a different identity %j", (change) => {
  const result = compare([scope], [{ ...scope, ...change }]);
  expect(result.status).toBe("unknown");
  expect(result.groups.flatMap((g) => g.runs.map((r) => r.gap)).sort()).toEqual(
    ["missing_audio_run", "missing_release_run"],
  );
});

it("preserves which side lost a retry and never pairs different attempt times", () => {
  const both = { ...scope, runCosts: [run, retry] };
  const later = {
    ...scope,
    runCosts: [{ ...run, attemptedAt: retry.attemptedAt }],
  };
  expect(compare([both], [later]).groups[0]!.runs).toMatchObject([
    { gap: "attempt_time_mismatch", status: "unknown" },
    { gap: "missing_release_run", status: "unknown" },
  ]);
  expect(compare([scope], [both]).groups[0]!.runs).toMatchObject([
    { status: "matched" },
    { gap: "missing_audio_run", status: "unknown" },
  ]);
  expect(compare([], [])).toEqual({
    status: "unknown",
    gaps: ["no_run_costs"],
    groups: [],
  });
});

it.each([
  [[scope, scope], "duplicate_release_scope"],
  [[scope, { ...scope, profile: "other" }], "duplicate_release_run"],
  [[{ ...scope, runCosts: [run, run] }], "duplicate_release_run"],
  [[{ ...scope, runCosts: [] }], "invalid_release_scope"],
  [
    [{ ...scope, runCosts: [{ ...run, runIdHash: "" }] }],
    "invalid_release_cost",
  ],
  [
    [{ ...scope, runCosts: [{ ...run, billedUsdMicros: -1 }] }],
    "invalid_release_cost",
  ],
  [
    [
      {
        ...scope,
        runCosts: [
          { ...run, budgetVerified: true, casesWithUnverifiedUsage: 1 },
        ],
      },
    ],
    "invalid_release_cost",
  ],
] satisfies [CostScope[], string][])(
  "rejects ambiguous or invalid projections (%s) with %s",
  (scopes, gap) => {
    expect(compare([scope], scopes)).toEqual({
      status: "unknown",
      gaps: [gap],
      groups: [],
    });
    expect(compare(scopes, [scope])).toEqual({
      status: "unknown",
      gaps: [gap.replace("release", "audio")],
      groups: [],
    });
  },
);
