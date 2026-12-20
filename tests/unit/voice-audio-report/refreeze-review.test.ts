import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { expect, it } from "vitest";

const load = createRequire(import.meta.url);
const { buildRetestIndex, matchRetestEvidence } = load("./retest-history.mjs");
const manifest = readFileSync(
  new URL(
    "../../../docs/04-uat/voice-customer-service-release-candidate.md",
    import.meta.url,
  ),
  "utf8",
);
// Use the manifest's baseline fields (§2) as an independent expectation
// for the candidate history (§3). Never pin the test to one generation.
const [current, previous, original] = [
  ...manifest
    .split("## 2.")[1]!
    .split("| `merge_pr`")[0]!
    .matchAll(/merge_sha.*?\| [*]*`([a-f0-9]{40})`/g),
].map((match) => match[1]!) as [string, string, string];
const other = "e".repeat(40);
const fixTaskId = "VOICE-E2E-FAULT-001";
const profile = "d2-live";
const retestScope = ["VA-L03", "VA-B04"];

it("reproduces the original pairing without a release freeze decision", () => {
  const failure = {
    candidateSha: original,
    profile,
    attemptedAt: "2026-12-14T01:00:00.000Z",
    remediation: { fixTaskId, retestScope },
  };
  const histories = new Map(
    retestScope.map((id, i) => [
      id,
      [
        {
          candidateSha: current,
          profile,
          attemptedAt: "2026-12-14T02:00:00.000Z",
          scopeSha256: "b".repeat(64),
          runIdHash: String(i + 1).repeat(64),
          formalStatus: "passed",
          artifactsVerified: true,
          retestOfFixTaskId: fixTaskId,
        },
      ],
    ]),
  );
  const groups = buildRetestIndex(histories, () => true);
  const paired = matchRetestEvidence(failure, groups);
  expect(paired).toHaveLength(1);
  expect(paired[0].candidateSha).toBe(current);
  expect(new Set([original, previous, current, other]).size).toBe(4);
});
