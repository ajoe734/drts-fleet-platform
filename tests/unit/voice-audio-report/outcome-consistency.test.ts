import { expect, it } from "vitest";
import {
  profileSha256,
  runCoverage,
  type ReleaseReport,
} from "../voice-release-evidence/run-coverage";
import { projectHarnessOutcome } from "./outcome-consistency";
import { compareD2Scopes, type AudioCase } from "./scope-consistency";

// Exercise incomplete and legacy projections that a fresh reconcile cannot
// produce. Real, validated pairs including repeated failures use the CLI suite.
const initial: ReleaseReport = JSON.parse(runCoverage(["--initial"]).stdout);
function projections() {
  const release = structuredClone(initial);
  const caseId = "VA-L03";
  const profile = "private-profile";
  const item = release.cases
    .find((row) => row.case_id === caseId)!
    .items.find((i) => i.level === "D2_formal_composition_live_provider")!;
  const scope = {
    candidateSha: "a".repeat(40),
    scopeSha256: "b".repeat(64),
    latestFormalStatus: "not_run" as const,
    fullyAccepted: false,
    gaps: [],
    attempts: (["failed", "blocked", "not_run"] as const).map(
      (formalStatus, i) => ({
        formalStatus,
        harnessOutcome: ["no_audio", "blocked", "not_executed"][i]!,
        attemptedAt: `2026-12-14T0${i}:00:00.000Z`,
        runIdHash: String(i + 1).repeat(64),
        gaps: [],
      }),
    ),
  };
  const row: AudioCase = {
    caseId,
    requiresD2Report: true,
    formalStatus: "not_run",
    byScope: [{ ...scope, profile }],
  };
  item.audioScopes.push({
    ...structuredClone(scope),
    profileSha256: profileSha256(profile),
  });
  const compare = () => compareD2Scopes([row], release, false, false).cases[0]!;
  return {
    compare,
    audio: row.byScope[0]!.attempts,
    published: item.audioScopes[0]!.attempts,
    row,
    item,
  };
}

it("retains blocked, unexecuted and technical success independently of formal status", () => {
  const { compare, published } = projections();
  expect(compare().groups[0]!.outcome).toEqual({
    status: "matched",
    differences: [],
  });
  published[2]!.harnessOutcome = "success";
  expect(compare()).toMatchObject({
    status: "matched",
    acceptanceStatus: "matched",
    outcomeStatus: "mismatch",
    groups: [
      {
        outcome: {
          status: "mismatch",
          differences: [
            { index: 2, audio: "not_executed", release: "success" },
          ],
        },
      },
    ],
  });
});

it.each(["audio", "release"])(
  "discards partial deltas for absent or private %s outcomes",
  (side) => {
    const { compare, audio, published } = projections();
    published[0]!.harnessOutcome = "timeout";
    const last = (side === "audio" ? audio : published)[2]!;
    delete last.harnessOutcome;
    const absent = compare();
    expect(absent.outcomeStatus).toBe("unknown");
    expect(absent.groups[0]!.outcome).toEqual({ status: "unknown" });
    expect(absent.acceptanceStatus).toBe("matched");
    for (const value of [
      "private/diagnosis",
      "SIP_SIGNALING",
      "constructor",
      ["failed"],
      { reason: "private" },
      null,
    ]) {
      expect(projectHarnessOutcome(value)).toEqual({});
      last.harnessOutcome = value;
      expect(compare()).toEqual(absent);
    }
    expect(JSON.stringify(absent)).not.toContain("private");
  },
);

it.each([
  "duplicate audio",
  "duplicate release",
  "missing run",
  "reordered",
  "shorter",
  "duplicate scope",
  "missing scope",
  "time drift",
  "empty",
])("leaves attribution unknown for %s", (kind) => {
  const { compare, audio, published, row, item } = projections();
  published[0]!.harnessOutcome = "failed";
  switch (kind) {
    case "duplicate audio":
      audio[1]!.runIdHash = audio[0]!.runIdHash;
      break;
    case "duplicate release":
      published[1]!.runIdHash = published[0]!.runIdHash;
      break;
    case "missing run":
      published[2]!.runIdHash = null;
      break;
    case "reordered":
      published.reverse();
      break;
    case "shorter":
      published.pop();
      break;
    case "duplicate scope":
      row.byScope.push(row.byScope[0]!);
      break;
    case "missing scope":
      item.audioScopes.length = 0;
      break;
    case "time drift":
      published[2]!.attemptedAt = "2026-12-14T03:00:00.000Z";
      break;
    case "empty":
      published.length = audio.length = 0;
      break;
  }
  const result = compare();
  expect(result.outcomeStatus).toBe("unknown");
  expect(result.groups[0]!.outcome).toEqual({ status: "unknown" });
  if (kind === "time drift") {
    expect(result.groups[0]!.gaps).toEqual(["attempt_time_mismatch"]);
    expect(result.acceptanceStatus).toBe("matched");
  }
});
