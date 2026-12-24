import { expect, it } from "vitest";
import {
  profileSha256,
  runCoverage,
} from "../voice-release-evidence/run-coverage";
import { bindReleaseExecution } from "./correlation-consistency";
import { compareD2Scopes, type AudioCase } from "./scope-consistency";

const initial = runCoverage(["--initial"], { forReview: true }).release!;
const complete = {
  attemptIdHash: "a".repeat(64),
  callIdHash: "b".repeat(64),
  channelIdHash: "c".repeat(64),
  workerSessionIdHash: "d".repeat(64),
};

// Exercise damaged/legacy projections after the formal reader boundary.
function projections() {
  const release = structuredClone(initial);
  const caseId = "VA-L03";
  const profile = "private-profile";
  const item = release.cases
    .find((c) => c.case_id === caseId)!
    .items.find((i) => i.level === "D2_formal_composition_live_provider")!;
  const common = {
    candidateSha: "a".repeat(40),
    scopeSha256: "b".repeat(64),
    latestFormalStatus: "failed" as const,
    fullyAccepted: false,
    gaps: [],
  };
  const attempts = [1, 2].map((i) => ({
    attemptedAt: `2026-12-14T0${i}:00:00.000Z`,
    runIdHash: String(i).repeat(64),
    formalStatus: "failed" as const,
    harnessOutcome: "no_answer",
    gaps: [],
  }));
  const row: AudioCase = {
    caseId,
    requiresD2Report: true,
    formalStatus: "failed",
    byScope: [
      {
        ...common,
        profile,
        attempts: attempts.map((entry) => ({
          ...entry,
          correlation: complete,
        })),
      },
    ],
  };
  item.audioScopes.push({
    ...common,
    profileSha256: profileSha256(profile),
    attempts: attempts.map((entry) => bindReleaseExecution(entry, complete)),
  });
  const compare = () => compareD2Scopes([row], release, false, false).cases[0]!;
  return {
    audio: row.byScope[0]!.attempts,
    published: item.audioScopes[0]!.attempts,
    item,
    compare,
  };
}

it("compares a private snapshot, ignoring injected public fields and unrelated data", () => {
  const { audio, published, compare } = projections();
  const source = { ...complete, callIdHash: "f".repeat(64), phone: "private" };
  bindReleaseExecution(published[0]!, source);
  source.callIdHash = complete.callIdHash;
  Object.assign(published[0]!, { correlation: complete });
  audio[1]!.correlation = { ...complete, transcript: "private" };
  const row = compare();
  expect(row.executionStatus).toBe("mismatch");
  expect(row.groups[0]!.execution).toEqual({
    status: "mismatch",
    differences: [{ index: 0, fields: ["call"] }],
  });
  for (const value of [
    "private",
    "correlation",
    "f".repeat(64),
    ...Object.values(complete),
  ])
    expect(JSON.stringify(row.groups[0]!.execution)).not.toContain(value);
  published[0] = structuredClone(published[0]!);
  expect(compare().executionStatus).toBe("unknown");
});

it.each(["audio", "release"])(
  "withholds earlier differences for incomplete %s evidence",
  (side) => {
    const { audio, published, compare } = projections();
    expect(compare().executionStatus).toBe("matched");
    audio[0]!.correlation = { ...complete, attemptIdHash: "e".repeat(64) };
    for (const key of Object.keys(complete)) {
      for (const bad of [
        undefined,
        null,
        "private",
        "A".repeat(64),
        ["private"],
      ]) {
        const value = { ...complete, [key]: bad };
        if (side === "audio") audio[1]!.correlation = value;
        else bindReleaseExecution(published[1]!, value);
        const row = compare();
        expect(row.executionStatus).toBe("unknown");
        expect(row.groups[0]!.execution).toEqual({ status: "unknown" });
      }
    }
  },
);

it.each(["not_executed", "blocked"])(
  "does not match absent executions for %s",
  (outcome) => {
    const { audio, published, compare } = projections();
    for (const [i, entry] of audio.entries()) {
      Object.assign(entry, { correlation: null, harnessOutcome: outcome });
      expect(compare().executionStatus).toBe("unknown");
      const right = published[i]!;
      right.harnessOutcome = outcome;
      bindReleaseExecution(right, null);
      expect(compare().executionStatus).toBe(i ? "not_applicable" : "unknown");
    }
  },
);

it.each([
  "time drift",
  "equal times",
  "duplicate run",
  "missing run",
  "reversed runs",
  "both reversed",
  "missing attempt",
  "duplicate scope",
  "unresolved receipt",
])("does not compare execution identities with %s", (kind) => {
  const { audio, published, item, compare } = projections();
  audio[0]!.correlation = { ...complete, channelIdHash: "f".repeat(64) };
  expect(compare().executionStatus).toBe("mismatch");
  switch (kind) {
    case "time drift":
      published[1]!.attemptedAt = "2026-12-14T03:00:00.000Z";
      break;
    case "equal times":
      audio[1]!.attemptedAt = published[1]!.attemptedAt = audio[0]!.attemptedAt;
      break;
    case "duplicate run":
      audio[1]!.runIdHash = audio[0]!.runIdHash;
      break;
    case "missing run":
      published[0]!.runIdHash = null;
      break;
    case "reversed runs":
      published.reverse();
      break;
    case "both reversed":
      published.reverse();
      audio.reverse();
      break;
    case "missing attempt":
      published.pop();
      break;
    case "duplicate scope":
      item.audioScopes.push(item.audioScopes[0]!);
      break;
    case "unresolved receipt":
      item.gaps.push("audio.unresolved");
      break;
  }
  const row = compare();
  expect(row.executionStatus).toBe("unknown");
  expect(row.groups[0]!.execution).toEqual({ status: "unknown" });
});
