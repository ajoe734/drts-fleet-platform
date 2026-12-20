import assert from "node:assert/strict";
import { test } from "node:test";
import { buildRetestIndex, matchRetestEvidence } from "./retest-history.mjs";

const fixTaskId = "VOICE-E2E-FAULT-008";
const failure = {
  candidateSha: "a".repeat(40),
  profile: "live",
  attemptedAt: "2026-12-14T00:00:00.000Z",
  remediation: { fixTaskId, retestScope: ["VA-A03", "VA-A04"] },
};

function pass(hour, candidate = "b") {
  return {
    candidateSha: candidate.repeat(40),
    profile: "live",
    scopeSha256: candidate.repeat(64),
    retestOfFixTaskId: fixTaskId,
    formalStatus: "passed",
    artifactsVerified: true,
    runIdHash: String(hour).repeat(64),
    attemptedAt: `2026-12-14T0${hour}:00:00.000Z`,
  };
}

test("only the latest qualifying run of each claimed case is projected, independent of history order", () => {
  const latest = {
    ...pass(4),
    callId: "private",
    correlation: { extra: true },
  };
  const other = pass(2);
  const histories = [
    ["VA-A03", [pass(1), latest, { ...pass(5), retestOfFixTaskId: null }]],
    ["VA-A04", [other]],
    ["VA-A05", [pass(3)]],
  ];
  const expected = [
    {
      candidateSha: latest.candidateSha,
      profile: "live",
      scopeSha256: latest.scopeSha256,
      fixTaskId,
      cases: [
        {
          caseId: "VA-A03",
          runIdHash: latest.runIdHash,
          attemptedAt: latest.attemptedAt,
        },
        {
          caseId: "VA-A04",
          runIdHash: other.runIdHash,
          attemptedAt: other.attemptedAt,
        },
      ],
    },
  ];
  const reversed = histories
    .toReversed()
    .map(([id, entries]) => [id, entries.toReversed()]);
  for (const order of [histories, reversed]) {
    const index = buildRetestIndex(new Map(order), () => true);
    assert.deepEqual(matchRetestEvidence(failure, index), expected);
    // A second claim on the same index cannot borrow an earlier case pass.
    assert.deepEqual(
      matchRetestEvidence(
        { ...failure, attemptedAt: other.attemptedAt },
        index,
      ),
      [],
    );
  }
});

test("a later regression removes only the affected candidate's complete group", () => {
  const b = [pass(1), pass(2)];
  const c = [pass(3, "c"), pass(4, "c")];
  function evidence(extra) {
    const histories = new Map([
      ["VA-A03", [c[0], b[0]]],
      ["VA-A04", [c[1], b[1], ...extra]],
    ]);
    return matchRetestEvidence(
      failure,
      buildRetestIndex(histories, () => true),
    );
  }
  const before = evidence([]);
  assert.deepEqual(
    before.map((group) => group.candidateSha),
    [b[0].candidateSha, c[0].candidateSha],
  );
  const regression = {
    ...pass(5),
    formalStatus: "failed",
    retestOfFixTaskId: null,
  };
  assert.deepEqual(evidence([regression]), [before[1]]);
});
