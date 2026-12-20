import assert from "node:assert/strict";
import { test } from "node:test";
import { buildRetestIndex, matchRetestEvidence } from "./retest-history.mjs";

const fixTaskId = "VOICE-E2E-FAULT-008";
const otherFix = "VOICE-E2E-UNRELATED-011";

// Normalized, de-identified entries as recorded by reconcile.mjs. The public
// entry point and byte verification are exercised in reconcile.test.mjs.
function retest(hour, overrides = {}) {
  return {
    attemptedAt: `2026-12-14T0${hour}:00:00.000Z`,
    candidateSha: "b".repeat(40),
    runIdHash: String(hour).repeat(64),
    profile: "live",
    scopeSha256: "1".repeat(64),
    formalStatus: "passed",
    artifactsVerified: true,
    retestOfFixTaskId: fixTaskId,
    ...overrides,
  };
}

function matches(a03, a04) {
  const histories = new Map([
    ["VA-A03", a03],
    ["VA-A04", a04],
  ]);
  const groups = buildRetestIndex(histories, (caseId) => caseId === "VA-A04");
  return matchRetestEvidence(
    {
      attemptedAt: "2026-12-14T01:00:00.000Z",
      candidateSha: "a".repeat(40),
      profile: "live",
      remediation: { fixTaskId, retestScope: ["VA-A03", "VA-A04"] },
    },
    groups,
  );
}

test("the last regression governs even when histories arrive out of order across scopes", () => {
  const secondScope = "2".repeat(64);
  const history = [
    retest(6, { retestOfFixTaskId: otherFix }),
    retest(5, {
      scopeSha256: secondScope,
      formalStatus: "failed",
      retestOfFixTaskId: otherFix,
    }),
    retest(4),
    retest(3, {
      scopeSha256: secondScope,
      formalStatus: "blocked",
      retestOfFixTaskId: null,
    }),
  ];
  for (const attempts of [history, history.toReversed()]) {
    assert.deepEqual(matches([retest(2)], attempts), []);
    assert.equal(matches([retest(2)], [retest(7), ...attempts]).length, 1);
  }
});

test("each regressed case needs its own later retest of the claimed fix in the shared scope", () => {
  const a03 = [retest(2), retest(3, { formalStatus: "failed" })];
  const a04 = [retest(2), retest(4, { formalStatus: "not_run" }), retest(5)];
  assert.deepEqual(matches(a03, a04), []);
  assert.deepEqual(
    matches([...a03, retest(6, { scopeSha256: "2".repeat(64) })], a04),
    [],
  );
  assert.equal(matches([...a03, retest(6)], a04).length, 1);
});

test("an unverified D2 pass breaks earlier evidence until the original fix has verified bytes again", () => {
  const a03 = [retest(2, { artifactsVerified: false })];
  const a04 = [
    retest(2),
    retest(3, { artifactsVerified: false, retestOfFixTaskId: null }),
    retest(4, { retestOfFixTaskId: otherFix }),
  ];
  assert.deepEqual(matches(a03, a04), []);
  assert.deepEqual(
    matches(a03, [...a04, retest(5, { artifactsVerified: false })]),
    [],
  );
  assert.equal(matches(a03, [...a04, retest(5)]).length, 1);
});

test("later passes for other fixes and regressions on other versions or profiles preserve valid evidence", () => {
  const a04 = [
    retest(2),
    retest(3, { retestOfFixTaskId: otherFix }),
    retest(4, { candidateSha: "c".repeat(40), formalStatus: "failed" }),
    retest(5, { profile: "other", formalStatus: "blocked" }),
  ];
  const [group] = matches([retest(2)], a04);
  assert.equal(group.cases[1].runIdHash, a04[0].runIdHash);
});

test("retests must be strictly later than both the original failure and any regression", () => {
  const a03 = [retest(2)];
  const regression = retest(3, {
    formalStatus: "blocked",
    scopeSha256: "2".repeat(64),
  });
  assert.deepEqual(matches(a03, [retest(1)]), []);
  assert.deepEqual(matches(a03, [retest(3), regression]), []);
  assert.equal(matches(a03, [retest(4), regression]).length, 1);
});
