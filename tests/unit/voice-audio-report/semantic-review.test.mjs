import assert from "node:assert/strict";
import { test } from "node:test";
import { projectSemanticReview } from "./semantic-review.mjs";

const wav = "a".repeat(64);
const review = {
  raterIdHash: "b".repeat(64),
  method: "independent_human",
  verdict: "fail",
  assistantWavSha256: wav,
};

test("only source review fields and the observed digest survive projection", () => {
  const source = {
    ...review,
    assessment: { uri: "controlled-location", sha256: "c".repeat(64) },
    comment: "private comment",
    raterName: "private name",
    artifactsVerified: true,
  };
  const assistant = { wav: { sha256: wav, uri: "private audio" } };
  const result = projectSemanticReview(
    {
      semanticReviews: [source],
      execution: { observed: { media: { assistant } } },
    },
    2,
  );
  source.verdict = "pass";
  assistant.wav.sha256 = "d".repeat(64);
  assert.deepEqual(result, {
    minIndependentRaters: 2,
    raterCount: 1,
    observedAssistantWavSha256: wav,
    reviews: [{ ...review, matchesObservedAudio: true }],
  });
});

test("repeated source raters on a failure retain both verdicts without inflating headcount", () => {
  const result = projectSemanticReview(
    {
      status: "fail",
      execution: { observed: {} },
      semanticReviews: [review, { ...review, verdict: "pass" }],
    },
    2,
  );
  assert.equal(result.raterCount, 1);
  assert.equal(result.observedAssistantWavSha256, null);
  assert.deepEqual(result.reviews, [
    { ...review, matchesObservedAudio: null },
    { ...review, verdict: "pass", matchesObservedAudio: null },
  ]);
});
