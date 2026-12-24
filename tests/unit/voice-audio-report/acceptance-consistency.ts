// Both readers project reconcile.mjs byScope. Artifact attestations and the
// release item's receipt/ledger gaps are not part of this common projection.
type Acceptance = {
  fullyAccepted: boolean;
  gaps?: string[];
  attempts: { gaps: string[] }[];
};

// Only emit the fixed codes from reconcileRemediation, withRetestVerification
// and byScope. Unknown projections must not leak new reader diagnostics.
const attemptCodes = new Set([
  "missing_deidentified_correlation",
  "missing_owner",
  "missing_fix_task",
  "misrouted_fix_task",
  "missing_retest_scope",
  "unverified_remediation_routing",
  "pending_remediation_verification",
]);
const scopeCodes = new Set([
  ...attemptCodes,
  "media_only_pass_is_not_live_acceptance",
  "missing_verified_artifacts",
  "pending_d1_approval",
  "pending_d2_approval",
  "pending_d3_approval",
  "pending_d4_approval",
]);

function gapDelta(
  audio: string[] | undefined,
  release: string[] | undefined,
  codes: Set<string>,
) {
  if (!Array.isArray(audio) || !Array.isArray(release)) return;
  const left = new Set(audio);
  const right = new Set(release);
  for (const code of [...left, ...right]) if (!codes.has(code)) return;
  return {
    audioOnly: [...left].filter((code) => !right.has(code)).sort(),
    releaseOnly: [...right].filter((code) => !left.has(code)).sort(),
  };
}

// compareGroup supplies a pair only after binding the complete, ordered
// sequence of unique run hashes. Report positions within that scope, never IDs.
export function compareBoundAcceptance(
  pair: { audio: Acceptance; release: Acceptance } | null,
) {
  const unknown = { status: "unknown" } as const;
  if (!pair) return unknown;
  const { audio, release } = pair;
  const scopeGaps = gapDelta(audio.gaps, release.gaps, scopeCodes);
  if (
    !scopeGaps ||
    typeof audio.fullyAccepted !== "boolean" ||
    typeof release.fullyAccepted !== "boolean"
  )
    return unknown;
  const fullyAcceptedMismatch = audio.fullyAccepted !== release.fullyAccepted;
  const attemptGaps = [];
  for (const [index, attempt] of audio.attempts.entries()) {
    const delta = gapDelta(
      attempt.gaps,
      release.attempts[index]?.gaps,
      attemptCodes,
    );
    if (!delta) return unknown;
    if (delta.audioOnly.length || delta.releaseOnly.length)
      attemptGaps.push({ index, ...delta });
  }
  const mismatch =
    fullyAcceptedMismatch ||
    scopeGaps.audioOnly.length ||
    scopeGaps.releaseOnly.length ||
    attemptGaps.length;
  return {
    status: mismatch ? "mismatch" : "matched",
    fullyAcceptedMismatch,
    scopeGaps,
    attemptGaps,
  };
}
