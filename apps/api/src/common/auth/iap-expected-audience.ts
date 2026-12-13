/**
 * IAP assertion audience accepted by the API.
 *
 * A single `IAP_EXPECTED_AUDIENCE` value keeps its exact-match meaning, with
 * the legacy `IAP_AUDIENCE` / `JWT_AUDIENCE` fallback chain unchanged.
 *
 * A comma-separated list serves an API that receives assertions forwarded by
 * several IAP-protected consoles, each with its own Cloud Run IAP audience
 * (staging phase 1). An assertion must then equal one listed entry exactly.
 * Entries are trimmed and empty entries dropped; a list that is empty or
 * contains `*` accepts nothing.
 */
export type IapExpectedAudience = string | readonly string[];

type EnvLike = Record<string, string | undefined>;

export function resolveIapExpectedAudience(
  env: EnvLike = process.env,
): IapExpectedAudience | undefined {
  const configured = env.IAP_EXPECTED_AUDIENCE;
  if (configured?.includes(","))
    return configured
      .split(",")
      .map((audience) => audience.trim())
      .filter(Boolean);
  return configured || env.IAP_AUDIENCE || env.JWT_AUDIENCE;
}

export function isAcceptedIapAudienceList(
  accepted: readonly string[],
  audience: unknown,
): boolean {
  return (
    accepted.length > 0 &&
    !accepted.includes("*") &&
    typeof audience === "string" &&
    accepted.includes(audience)
  );
}
