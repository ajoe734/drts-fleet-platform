import { expect, it } from "vitest";
import {
  bindReleaseRemediation,
  compareBoundRemediation,
} from "./remediation-consistency";

const caseId = "VA-L03";
const other = "VA-B04";
const base = {
  layer: "harness",
  owner: "VOICE-E2E-RTP-001",
  fixTaskId: "VOICE-E2E-RTP-001",
  caseSha256: "a".repeat(64),
  retestScope: [caseId, other],
};
const time = (i: number) => `2026-12-14T0${i}:00:00.000Z`;
function pair(a: unknown = base, b: unknown = base, statuses = ["failed"]) {
  const audio = statuses.map((formalStatus, i) => ({
    formalStatus,
    attemptedAt: time(i),
    remediation:
      formalStatus === "failed" || formalStatus === "blocked" ? a : null,
  }));
  const release = statuses.map((formalStatus, i) =>
    bindReleaseRemediation(
      { formalStatus, attemptedAt: time(i) },
      formalStatus === "failed" || formalStatus === "blocked" ? b : null,
      caseId,
    ),
  );
  return { audio: { attempts: audio }, release: { attempts: release } };
}

it("compares verified owner and unordered scope set without disclosing task or case names", () => {
  expect(
    compareBoundRemediation(
      pair(base, { ...base, retestScope: [other, caseId] }),
      caseId,
    ),
  ).toEqual({ status: "matched", differences: [] });
  const result = compareBoundRemediation(
    pair(base, { ...base, retestScope: [caseId] }),
    caseId,
  );
  expect(result).toEqual({
    status: "mismatch",
    differences: [{ index: 0, fields: ["retest_scope"] }],
  });
  expect(JSON.stringify(result)).not.toMatch(/VA-|VOICE-E2E|[a-f0-9]{64}/);
  expect(
    compareBoundRemediation(
      pair(base, {
        ...base,
        owner: "VOICE-E2E-FAULT-001",
        fixTaskId: "VOICE-E2E-FAULT-001",
      }),
      caseId,
    ),
  ).toEqual({
    status: "mismatch",
    differences: [{ index: 0, fields: ["owner", "fix_task"] }],
  });
});

it("does not infer ownership from missing, misbound or wrong-case evidence", () => {
  for (const value of [
    null,
    { ...base, retestScope: [other] },
    { ...base, owner: "WRONG" },
  ]) {
    expect(compareBoundRemediation(pair(base, value), caseId)).toEqual({
      status: "unknown",
    });
    expect(compareBoundRemediation(pair(value, base), caseId)).toEqual({
      status: "unknown",
    });
  }
  const bound = pair();
  bindReleaseRemediation(bound.release.attempts[0]!, undefined, caseId);
  expect(compareBoundRemediation(bound, caseId)).toEqual({ status: "unknown" });
  bindReleaseRemediation(bound.release.attempts[0]!, base, caseId);
  // The release projection cannot be recovered by parsing its public JSON.
  const roundTrip = JSON.parse(JSON.stringify(bound.release));
  expect(
    compareBoundRemediation({ audio: bound.audio, release: roundTrip }, caseId),
  ).toEqual({ status: "unknown" });
  expect(compareBoundRemediation(null, caseId)).toEqual({ status: "unknown" });
});

it("requires a valid identical verified case digest at each attempt, not just a matching run or routing", () => {
  const different = { ...base, caseSha256: "b".repeat(64) };
  for (const invalid of [
    different,
    { ...base, caseSha256: undefined },
    { ...base, caseSha256: "invalid" },
  ]) {
    expect(compareBoundRemediation(pair(base, invalid), caseId)).toEqual({
      status: "unknown",
    });
    expect(compareBoundRemediation(pair(invalid, base), caseId)).toEqual({
      status: "unknown",
    });
  }
  const both = pair(base, base, ["failed", "blocked"]);
  bindReleaseRemediation(both.release.attempts[0]!, different, caseId);
  bindReleaseRemediation(both.release.attempts[1]!, base, caseId);
  expect(compareBoundRemediation(both, caseId)).toEqual({ status: "unknown" });
  const swapped = pair(base, base, ["failed", "blocked"]);
  swapped.audio.attempts[1]!.remediation = different;
  bindReleaseRemediation(swapped.release.attempts[0]!, different, caseId);
  bindReleaseRemediation(swapped.release.attempts[1]!, base, caseId);
  expect(compareBoundRemediation(swapped, caseId)).toEqual({
    status: "unknown",
  });
  bindReleaseRemediation(swapped.release.attempts[0]!, base, caseId);
  bindReleaseRemediation(swapped.release.attempts[1]!, different, caseId);
  expect(compareBoundRemediation(swapped, caseId)).toEqual({
    status: "matched",
    differences: [],
  });
});

it("keeps ordered attempts separate; withholds partial matches and non-applicable runs", () => {
  const bound = pair(base, base, ["failed", "blocked"]);
  const otherScope = { ...base, retestScope: [caseId] };
  bindReleaseRemediation(bound.release.attempts[0]!, otherScope, caseId);
  bindReleaseRemediation(bound.release.attempts[1]!, otherScope, caseId);
  expect(compareBoundRemediation(bound, caseId)).toEqual({
    status: "mismatch",
    differences: [0, 1].map((index) => ({ index, fields: ["retest_scope"] })),
  });
  bindReleaseRemediation(bound.release.attempts[1]!, null, caseId);
  expect(compareBoundRemediation(bound, caseId)).toEqual({ status: "unknown" });
  expect(
    compareBoundRemediation(pair(null, null, ["passed", "not_run"]), caseId),
  ).toEqual({ status: "not_applicable" });
  const cross = pair(base, base, ["failed", "blocked"]);
  cross.release.attempts.reverse();
  expect(compareBoundRemediation(cross, caseId)).toEqual({ status: "unknown" });
});
