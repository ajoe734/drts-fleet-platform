import type { UiRefreshMetadata } from "@drts/contracts";

export type RocEvidenceClaim = "simulation" | "real_vehicle";
export type RocEvidenceScope = "simulation" | "unverified";

interface RocReadback {
  refresh: UiRefreshMetadata;
  usingFallback: boolean;
}

// Refresh metadata describes delivery, not hardware attestation. No current
// ROC endpoint supplies independently verified vehicle/recorder evidence.
export function supportsRocEvidenceClaim(
  readback: RocReadback,
  claim: RocEvidenceClaim,
): boolean {
  return (
    claim === "simulation" &&
    (readback.usingFallback || readback.refresh.source === "sandbox")
  );
}

// One simulated input limits the whole derived package to simulation.
export function rocEvidenceScope(
  ...inputs: {
    payload: { refresh: UiRefreshMetadata };
    usingFallback: boolean;
  }[]
): RocEvidenceScope {
  return inputs.some(({ payload, usingFallback }) =>
    supportsRocEvidenceClaim(
      { refresh: payload.refresh, usingFallback },
      "simulation",
    ),
  )
    ? "simulation"
    : "unverified";
}
