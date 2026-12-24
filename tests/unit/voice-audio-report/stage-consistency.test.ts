import { expect, it } from "vitest";
import {
  profileSha256,
  runCoverage,
  type ReleaseReport,
} from "../voice-release-evidence/run-coverage";
import { compareD2Scopes, type AudioCase } from "./scope-consistency";
import { projectStages, type StageFields } from "./stage-consistency";

const initial: ReleaseReport = JSON.parse(runCoverage(["--initial"]).stdout);
const ingress = { firstFailedStage: "RTP_INGRESS", lastSuccessfulStage: null };
const output = {
  firstFailedStage: "OUTPUT_AUDIO",
  lastSuccessfulStage: "RTP_INGRESS",
};
const noFailure = { firstFailedStage: null, lastSuccessfulStage: null };

// Exercise legacy or damaged projections that the current readers cannot
// produce. The real two-snapshot path is covered in refreeze-review.test.ts.
function projections() {
  const release = structuredClone(initial);
  const caseId = "VA-L03";
  const profile = "private-profile";
  const item = release.cases
    .find((row) => row.case_id === caseId)!
    .items.find(
      (item) => item.level === "D2_formal_composition_live_provider",
    )!;
  const scope = {
    candidateSha: "a".repeat(40),
    scopeSha256: "b".repeat(64),
    latestFormalStatus: "failed" as const,
    fullyAccepted: false,
    gaps: [],
    attempts: [ingress, output].map((stages, i) => ({
      ...stages,
      formalStatus: "failed" as const,
      harnessOutcome: "no_audio",
      attemptedAt: `2026-12-14T0${i}:00:00.000Z`,
      runIdHash: String(i + 1).repeat(64),
      gaps: [],
    })),
  };
  const row: AudioCase = {
    caseId,
    requiresD2Report: true,
    formalStatus: "failed",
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
    item,
  };
}

it("reports both positions when equal-outcome stages swap, without copying trace or identity fields", () => {
  const { compare, audio, published } = projections();
  expect(compare().stageStatus).toBe("matched");
  Object.assign(audio[0]!, {
    correlation: "private",
    firstFailedTraceSha256: "private",
  });
  Object.assign(published[0]!, output, {
    lastSuccessfulTraceSha256: "private",
  });
  Object.assign(published[1]!, ingress);
  const row = compare();
  expect(row).toMatchObject({
    status: "matched",
    outcomeStatus: "matched",
    acceptanceStatus: "matched",
    stageStatus: "mismatch",
  });
  expect(row.groups[0]!.stage).toEqual({
    status: "mismatch",
    differences: [
      { index: 0, audio: ingress, release: output },
      { index: 1, audio: output, release: ingress },
    ],
  });
  expect(JSON.stringify(row)).not.toContain("private");
});

it.each(["audio", "published"] as const)(
  "discards an earlier difference if either %s stage is missing or unknown",
  (side) => {
    for (const key of ["firstFailedStage", "lastSuccessfulStage"] as const) {
      const pair = projections();
      Object.assign(pair.published[0]!, output);
      const entry: StageFields & { formalStatus: string } = pair[side][1]!;
      delete entry[key];
      const missing = pair.compare();
      expect(missing.stageStatus).toBe("unknown");
      expect(missing.groups[0]!.stage).toEqual({ status: "unknown" });
      expect(missing.outcomeStatus).toBe("matched");
      expect(projectStages(entry)).toBeUndefined();
      for (const value of [
        "private/trace",
        "no_audio",
        "constructor",
        ["OUTPUT_AUDIO"],
        { stage: "private" },
      ]) {
        entry[key] = value;
        expect(projectStages(entry)).toBeUndefined();
        expect(pair.compare()).toEqual(missing);
      }
    }
  },
);

it("distinguishes a first-step failure from missing attribution and a blocker from a failure", () => {
  expect(projectStages({ formalStatus: "failed", ...ingress })).toEqual(
    ingress,
  );
  expect(
    projectStages({ formalStatus: "failed", ...noFailure }),
  ).toBeUndefined();
  expect(projectStages({ formalStatus: "blocked", ...output })).toEqual(output);
  for (const formalStatus of ["passed", "not_run", "blocked"]) {
    const entry = { formalStatus, ...noFailure, blockerStage: "SIP_SIGNALING" };
    expect(projectStages(entry)).toEqual(noFailure);
    expect(
      projectStages({ ...entry, lastSuccessfulStage: "RTP_INGRESS" }),
    ).toBeUndefined();
  }
  expect(projectStages({ formalStatus: "passed", ...ingress })).toBeUndefined();
  expect(
    projectStages({ formalStatus: "not_run", ...ingress }),
  ).toBeUndefined();
});

it.each([
  "duplicate run",
  "missing run",
  "reordered runs",
  "short history",
  "duplicate scope",
  "missing scope",
  "time drift",
  "equal times",
  "both reversed",
  "empty",
])("withholds stage differences for %s", (kind) => {
  const { compare, audio, published, item } = projections();
  Object.assign(published[0]!, output);
  switch (kind) {
    case "duplicate run":
      audio[1]!.runIdHash = audio[0]!.runIdHash;
      break;
    case "missing run":
      published[1]!.runIdHash = null;
      break;
    case "reordered runs":
      published.reverse();
      break;
    case "short history":
      published.pop();
      break;
    case "duplicate scope":
      item.audioScopes.push(item.audioScopes[0]!);
      break;
    case "missing scope":
      item.audioScopes.length = 0;
      break;
    case "time drift":
      published[1]!.attemptedAt = "2026-12-14T03:00:00.000Z";
      break;
    case "equal times":
      audio[1]!.attemptedAt = published[1]!.attemptedAt = audio[0]!.attemptedAt;
      break;
    case "both reversed":
      audio.reverse();
      published.reverse();
      break;
    case "empty":
      audio.length = published.length = 0;
      break;
  }
  const row = compare();
  expect(row.stageStatus).toBe("unknown");
  expect(row.groups[0]!.stage).toEqual({ status: "unknown" });
});
