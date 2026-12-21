import { createRequire } from "node:module";
import { expect, it } from "vitest";
import {
  bindReleaseSemanticReview,
  compareBoundSemantics,
} from "./semantic-consistency";

const { projectSemanticReview } = createRequire(import.meta.url)(
  "./semantic-review.mjs",
);
const wav = "a".repeat(64);
const other = "b".repeat(64);
const first = {
  raterIdHash: "c".repeat(64),
  method: "independent_human",
  verdict: "fail",
  assistantWavSha256: wav,
};
const second = { ...first, raterIdHash: "d".repeat(64), verdict: "pass" };

function projection(
  reviews = [first, second],
  minimum = 1,
  observed: string | null = wav,
) {
  return projectSemanticReview(
    {
      execution: {
        observed: observed
          ? { media: { assistant: { wav: { sha256: observed } } } }
          : {},
      },
      semanticReviews: reviews,
    },
    minimum,
  );
}

function pair(a: unknown[], b: unknown[]) {
  const formalStatus = "failed";
  return {
    audio: {
      attempts: a.map((semanticReview) => ({ formalStatus, semanticReview })),
    },
    release: {
      attempts: b.map((source) => {
        const attempt = { formalStatus };
        bindReleaseSemanticReview(attempt, source);
        return attempt;
      }),
    },
  };
}

it("retains only the detached release binding and ignores review order", () => {
  const source = projection([second, first]);
  const bound = pair([projection()], [source]);
  source.reviews[0].verdict = "fail";
  expect(compareBoundSemantics(bound)).toEqual({
    status: "matched",
    differences: [],
  });
  const entry = bound.release.attempts[0]!;
  expect(JSON.stringify(entry)).toBe('{"formalStatus":"failed"}');
  Object.assign(entry, { semanticReview: source });
  expect(compareBoundSemantics(bound).status).toBe("matched");
  expect(compareBoundSemantics(structuredClone(bound))).toEqual({
    status: "unknown",
  });
});

it.each([
  ["minimum", projection(undefined, 2), ["minimum_raters"]],
  ["headcount", projection([first]), ["rater_count", "rater_set"]],
  [
    "replacement",
    projection([second, { ...first, raterIdHash: other }]),
    ["rater_set"],
  ],
  // The v2 reader rejects other methods. Simulate drift after projection.
  [
    "method",
    projection([{ ...first, method: "private-method" }, second]),
    ["method"],
  ],
  [
    "exchanged verdicts",
    projection([
      { ...second, verdict: "fail" },
      { ...first, verdict: "pass" },
    ]),
    ["verdict"],
  ],
  [
    "reviewed WAV",
    projection([{ ...first, assistantWavSha256: other }, second]),
    ["audio_binding", "review_audio"],
  ],
  [
    "observed WAV",
    projection(undefined, 1, other),
    ["audio_binding", "observed_audio"],
  ],
  [
    "both WAVs",
    projection(
      [first, second].map((r) => ({ ...r, assistantWavSha256: other })),
      1,
      other,
    ),
    ["observed_audio", "review_audio"],
  ],
] as const)(
  "locates %s on a retry without exposing source fields",
  (_, changed, fields) => {
    const bound = pair(
      [projection(), projection(), projection()],
      [projection(), changed, projection()],
    );
    expect(compareBoundSemantics(bound)).toEqual({
      status: "mismatch",
      differences: [{ index: 1, fields }],
    });
  },
);

it("does not hide a changed digest behind two false binding flags", () => {
  const unbound = (hash: string) =>
    projection([{ ...first, assistantWavSha256: hash }]);
  expect(
    compareBoundSemantics(pair([unbound(other)], [unbound("f".repeat(64))])),
  ).toEqual({
    status: "mismatch",
    differences: [{ index: 0, fields: ["review_audio"] }],
  });
});

it.each([
  ["missing projection", undefined],
  ["missing audio", projection(undefined, 1, null)],
  ["no reviews", projection([], 0)],
  ["duplicate rater", projection([first, { ...first, verdict: "pass" }])],
  ["wrong distinct count", { ...projection(), raterCount: 1 }],
  ["out-of-range minimum", projection(undefined, 9)],
  [
    "malformed digest",
    projection([{ ...first, assistantWavSha256: "private" }]),
  ],
  ["invalid verdict", projection([{ ...first, verdict: "approved" }])],
  ["missing method", projection([{ ...first, method: "" }])],
  [
    "forged match",
    {
      ...projection([first]),
      reviews: [{ ...first, matchesObservedAudio: false }],
    },
  ],
] as const)("withholds partial findings for %s on either side", (_, bad) => {
  const valid = [projection(), projection()];
  const incomplete = [projection([first]), bad];
  for (const bound of [
    pair(valid, incomplete),
    pair(incomplete, valid),
    pair(incomplete, incomplete),
  ]) {
    expect(compareBoundSemantics(bound)).toEqual({ status: "unknown" });
  }
});

it("does not infer agreement from identical shortfalls or unbound evidence", () => {
  for (const value of [
    projection([first], 2),
    projection(undefined, 1, other),
    projection([{ ...first, method: "unsupported" }]),
  ]) {
    expect(compareBoundSemantics(pair([value], [value]))).toEqual({
      status: "unknown",
    });
  }
  expect(compareBoundSemantics(null)).toEqual({ status: "unknown" });
});
