import type { UiRefreshMetadata } from "@drts/contracts";

export type RocEvidenceClaim = "simulation" | "real_vehicle";
export type RocEvidenceScope = "simulation" | "unverified";

interface RocReadback {
  refresh: UiRefreshMetadata;
  usingFallback: boolean;
}

export interface RocPageReadback extends RocReadback {
  evidenceScope: RocEvidenceScope;
}

interface RocInput {
  payload: { refresh: UiRefreshMetadata };
  usingFallback: boolean;
}

// Refresh metadata describes delivery, not hardware attestation. No current
// ROC endpoint supplies independently verified vehicle/recorder evidence.
export function supportsRocEvidenceClaim(
  readback: RocReadback | RocPageReadback,
  claim: RocEvidenceClaim,
): boolean {
  return (
    claim === "simulation" &&
    (readback.usingFallback ||
      readback.refresh.source === "sandbox" ||
      ("evidenceScope" in readback && readback.evidenceScope === "simulation"))
  );
}

// One simulated input limits the whole derived package to simulation.
export function rocEvidenceScope(...inputs: RocInput[]): RocEvidenceScope {
  return inputs.some(({ payload, usingFallback }) =>
    supportsRocEvidenceClaim(
      { refresh: payload.refresh, usingFallback },
      "simulation",
    ),
  )
    ? "simulation"
    : "unverified";
}

// Keep the primary refresh intact even when another request limits the page.
export function rocPageReadback(
  primary: RocInput,
  ...others: RocInput[]
): RocPageReadback {
  const inputs = [primary, ...others];
  return {
    refresh: primary.payload.refresh,
    usingFallback: inputs.some((input) => input.usingFallback),
    evidenceScope: rocEvidenceScope(...inputs),
  };
}
