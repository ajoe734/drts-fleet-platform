// validateBundle checks independence and audio binding for live passes only.
// Other records can carry conflicting verdicts or lack observed audio. Count
// distinct source raters without treating their claims as approval. Digest
// equality says nothing about the attempt's separate byte verification.
export function projectSemanticReview(record, minIndependentRaters) {
  const observedAssistantWavSha256 =
    record.execution?.observed.media?.assistant.wav.sha256 ?? null;
  const reviews = (record.semanticReviews ?? []).map(
    ({ raterIdHash, method, verdict, assistantWavSha256 }) => ({
      raterIdHash,
      method,
      verdict,
      assistantWavSha256,
      matchesObservedAudio:
        observedAssistantWavSha256 === null
          ? null
          : assistantWavSha256 === observedAssistantWavSha256,
    }),
  );
  return {
    minIndependentRaters,
    raterCount: new Set(reviews.map((review) => review.raterIdHash)).size,
    observedAssistantWavSha256,
    reviews,
  };
}
