// Consume projectSemanticReview from the two formal readers. Only the audio
// report carries it in JSON. Keep a detached snapshot on the exact release
// attempt, never a lookup by run ID shared between cases or reads.
type Attempt = {
  formalStatus: string;
  semanticReview?: unknown;
};
type History = { attempts: Attempt[] };
type Review = {
  method: string;
  verdict: "pass" | "fail";
  wav: string;
};
type Field =
  | "minimum_raters"
  | "rater_count"
  | "rater_set"
  | "method"
  | "verdict"
  | "observed_audio"
  | "review_audio"
  | "audio_binding";

function digest(value: unknown): value is string {
  return typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
}

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function snapshot(value: unknown) {
  if (!object(value)) return;
  const {
    minIndependentRaters: minimum,
    observedAssistantWavSha256: observed,
    reviews,
  } = value;
  if (
    typeof minimum !== "number" ||
    !Number.isInteger(minimum) ||
    minimum < 0 ||
    minimum > 8 ||
    !digest(observed) ||
    !Array.isArray(reviews) ||
    !reviews.length ||
    reviews.length > 8
  )
    return;
  const raters = new Map<string, Review>();
  for (const review of reviews) {
    if (!object(review)) return;
    const {
      raterIdHash: id,
      method,
      verdict,
      assistantWavSha256: wav,
      matchesObservedAudio,
    } = review;
    if (
      !digest(id) ||
      raters.has(id) ||
      typeof method !== "string" ||
      !method.trim() ||
      (verdict !== "pass" && verdict !== "fail") ||
      !digest(wav) ||
      matchesObservedAudio !== (wav === observed)
    )
      return;
    raters.set(id, { method, verdict, wav });
  }
  if (value.raterCount !== raters.size) return;
  return { minimum, observed, raters };
}

const releaseReviews = new WeakMap<Attempt, ReturnType<typeof snapshot>>();

export function bindReleaseSemanticReview(projected: Attempt, source: unknown) {
  releaseReviews.set(projected, snapshot(source));
}

// compareGroup requires a complete ordered run and execution match before
// calling. Never pair raters by array position or borrow a later retry.
export function compareBoundSemantics(
  pair: { audio: History; release: History } | null,
) {
  const unknown = { status: "unknown" } as const;
  if (!pair) return unknown;
  const left = pair.audio.attempts;
  const right = pair.release.attempts;
  if (!left.length || left.length !== right.length) return unknown;
  const differences: { index: number; fields: Field[] }[] = [];
  for (const [index, audio] of left.entries()) {
    const release = right[index]!;
    const a = snapshot(audio.semanticReview);
    const b = releaseReviews.get(release);
    if (!a || !b || audio.formalStatus !== release.formalStatus) return unknown;
    const fields = new Set<Field>();
    if (a.minimum !== b.minimum) fields.add("minimum_raters");
    if (a.raters.size !== b.raters.size) fields.add("rater_count");
    if (
      a.raters.size !== b.raters.size ||
      [...a.raters.keys()].some((id) => !b.raters.has(id))
    )
      fields.add("rater_set");
    if (a.observed !== b.observed) fields.add("observed_audio");
    for (const [id, x] of a.raters) {
      const y = b.raters.get(id);
      if (!y) continue;
      if (x.method !== y.method) fields.add("method");
      if (x.verdict !== y.verdict) fields.add("verdict");
      if (x.wav !== y.wav) fields.add("review_audio");
      if ((x.wav === a.observed) !== (y.wav === b.observed))
        fields.add("audio_binding");
    }
    if (fields.size) differences.push({ index, fields: [...fields].sort() });
    // Identical shortfalls, unsupported methods and reviews of another WAV
    // cannot establish agreement. A concrete change above remains visible.
    else if (
      a.raters.size < a.minimum ||
      [...a.raters.values()].some(
        (r) => r.wav !== a.observed || r.method !== "independent_human",
      )
    )
      return unknown;
  }
  return { status: differences.length ? "mismatch" : "matched", differences };
}
