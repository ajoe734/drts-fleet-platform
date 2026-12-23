import { expect, it } from "vitest";
import {
  runCoverage,
  profileSha256,
  type ReleaseReport,
} from "../voice-release-evidence/run-coverage";
import { compareD2Scopes, type AudioCase } from "./scope-consistency";

// Vary just the reader projections. The pinned case map cannot independently
// change approval levels on one side. Real directories are covered by the CLI suite.
const initial: ReleaseReport = JSON.parse(runCoverage(["--initial"]).stdout);
function projections(status: "passed" | "failed" = "passed") {
  const caseId = "VA-L03";
  const profile = "private-profile";
  const release = structuredClone(initial);
  const item = release.cases
    .find((row) => row.case_id === caseId)!
    .items.find((i) => i.level === "D2_formal_composition_live_provider")!;
  const scope = {
    candidateSha: "a".repeat(40),
    scopeSha256: "b".repeat(64),
    latestFormalStatus: status,
    fullyAccepted: false,
    gaps: status === "passed" ? ["pending_d2_approval"] : [],
    attempts: ["c", "d"].map((id, i) => ({
      runIdHash: id.repeat(64),
      attemptedAt: `2026-12-14T0${i}:00:00.000Z`,
      formalStatus: status,
      gaps: [] as string[],
    })),
  };
  const audio = { ...scope, profile };
  const row: AudioCase = {
    caseId,
    requiresD2Report: true,
    formalStatus: status,
    byScope: [audio],
  };
  item.audioScopes.push({
    ...structuredClone(scope),
    profileSha256: profileSha256(profile),
  });
  const compare = () => compareD2Scopes([row], release, false, false).cases[0]!;
  return { audio, published: item.audioScopes[0]!, row, item, compare };
}

const matched = {
  status: "matched",
  fullyAcceptedMismatch: false,
  scopeGaps: { audioOnly: [], releaseOnly: [] },
  attemptGaps: [],
};

it("compares identical snapshots without granting acceptance", () => {
  const { compare } = projections();
  expect(compare()).toMatchObject({
    status: "matched",
    acceptanceStatus: "matched",
    groups: [
      {
        acceptance: matched,
        audio: { fullyAccepted: false },
        release: { fullyAccepted: false },
      },
    ],
  });
});

it("treats scope and attempt gaps as sets without mutating either projection", () => {
  const { audio, published, compare } = projections("failed");
  audio.gaps.push("missing_owner", "missing_fix_task", "missing_owner");
  published.gaps.push("missing_fix_task", "missing_owner");
  audio.attempts[0]!.gaps.push("missing_owner", "missing_fix_task");
  published.attempts[0]!.gaps.push(
    "missing_fix_task",
    "missing_owner",
    "missing_owner",
  );
  const before = structuredClone([audio, published]);
  expect(compare().groups[0]!.acceptance).toEqual(matched);
  expect([audio, published]).toEqual(before);
});

it("diagnoses a changed fullyAccepted alone with unchanged history and gaps", () => {
  const { audio, published, compare } = projections();
  audio.gaps = [];
  published.gaps = [];
  audio.fullyAccepted = true;
  expect(compare()).toMatchObject({
    status: "matched",
    acceptanceStatus: "mismatch",
    groups: [
      {
        status: "matched",
        gaps: [],
        runBinding: "matched",
        audio: { fullyAccepted: true },
        release: { fullyAccepted: false },
        acceptance: {
          ...matched,
          status: "mismatch",
          fullyAcceptedMismatch: true,
        },
      },
    ],
  });
});

it("keeps both directions of approval and artifact differences, excluding common gaps", () => {
  const { audio, published, compare } = projections();
  audio.gaps.push("pending_d4_approval", "pending_d1_approval");
  published.gaps.push("pending_d3_approval", "missing_verified_artifacts");
  expect(compare().groups[0]!.acceptance).toEqual({
    ...matched,
    status: "mismatch",
    scopeGaps: {
      audioOnly: ["pending_d1_approval", "pending_d4_approval"],
      releaseOnly: ["missing_verified_artifacts", "pending_d3_approval"],
    },
  });
});

it("locates one-sided gaps on different runs even when the scope union is identical", () => {
  const { audio, published, compare } = projections("failed");
  const code = "pending_remediation_verification";
  audio.gaps.push(code);
  published.gaps.push(code);
  audio.attempts[0]!.gaps.push(code);
  published.attempts[1]!.gaps.push(code);
  expect(compare().groups[0]!.acceptance).toEqual({
    ...matched,
    status: "mismatch",
    attemptGaps: [
      { index: 0, audioOnly: [code], releaseOnly: [] },
      { index: 1, audioOnly: [], releaseOnly: [code] },
    ],
  });
});

it.each([
  "duplicate audio",
  "duplicate release",
  "null",
  "reordered",
  "shorter",
  "missing scope",
  "duplicate scope",
])("withholds acceptance comparison for %s binding", (kind) => {
  const { audio, published, compare, item, row } = projections();
  published.fullyAccepted = true;
  published.gaps = [];
  const attempts = published.attempts;
  switch (kind) {
    case "duplicate audio":
      audio.attempts[1]!.runIdHash = audio.attempts[0]!.runIdHash;
      break;
    case "duplicate release":
      attempts[1]!.runIdHash = attempts[0]!.runIdHash;
      break;
    case "null":
      attempts[0]!.runIdHash = null;
      break;
    case "reordered":
      attempts.reverse();
      break;
    case "shorter":
      attempts.pop();
      break;
    case "missing scope":
      item.audioScopes.length = 0;
      break;
    case "duplicate scope":
      row.byScope.push(audio);
      break;
  }
  const result = compare();
  expect(result.acceptanceStatus).toBe("unknown");
  expect(result.groups[0]!.runBinding).toBe("unknown");
  expect(result.groups[0]!.acceptance).toEqual({ status: "unknown" });
});

it("preserves independent history differences when run IDs still bind", () => {
  const { published, compare } = projections();
  published.attempts[0]!.formalStatus = "blocked";
  expect(compare()).toMatchObject({
    status: "mismatch",
    acceptanceStatus: "matched",
    groups: [
      {
        runBinding: "matched",
        gaps: ["formal_history_mismatch"],
        acceptance: matched,
      },
    ],
  });
});

it("does not substitute an empty list for absent gaps or echo unrecognized diagnostics", () => {
  const { row, published, compare } = projections();
  published.attempts[0]!.gaps.push("private/receipt");
  const result = compare();
  expect(result.acceptanceStatus).toBe("unknown");
  expect(JSON.stringify(result)).not.toContain("private");
  published.attempts[0]!.gaps = [];
  delete row.byScope[0]!.gaps;
  expect(compare().acceptanceStatus).toBe("unknown");
});
