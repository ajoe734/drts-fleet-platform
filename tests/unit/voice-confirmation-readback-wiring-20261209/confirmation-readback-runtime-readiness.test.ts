import { describe, expect, it } from "vitest";
import { computeVoiceRuntimeReadiness } from "../../../apps/voice-media-worker/src/server";

/**
 * VOICE-CONFIRMATION-READBACK-PRODUCTION-WIRING-20261209.
 *
 * Split out from ./confirmation-readback-production-wiring.test.ts because
 * `computeVoiceRuntimeReadiness` is exported only from
 * `../../../apps/voice-media-worker/src/server` (the barrel module), which
 * transitively pulls in `./recording/recording-adapter-factory` ->
 * `./recording/s3-object-store-client` -> `@aws-sdk/client-s3`. That
 * package is not present in this VM's shared `node_modules` today --
 * confirmed pre-existing by running the unmodified
 * `tests/unit/voice-llm-redesign-20261207/f02-confirmation-readback-wiring.test.ts`
 * (which imports `computeVoiceRuntimeReadiness` from the same barrel) and
 * observing the identical `Cannot find package '@aws-sdk/client-s3'`
 * failure. Per AGENTS.md this worker must not run `pnpm install` on this
 * VM to fix that; hosted CI has the full dependency tree and executes this
 * file for real -- local verification here is blocked exactly the same
 * way F02's own file already is, not newly broken by this change.
 */

describe("VOICE-CONFIRMATION-READBACK-PRODUCTION-WIRING-20261209: computeVoiceRuntimeReadiness honesty fix", () => {
  const baseInput = {
    legacyCompositionCapable: false,
    legacyNotCapableReason: "twm_unconfigured",
    nativeRouteEnabled: true,
    hasNativeDuplexSessionFactory: true,
    hasPbxGateway: true,
    hasVoiceApiClient: true,
  };

  it("regression guard: omitting the new flag preserves the exact pre-fix result for existing callers (tests/unit/voice-llm-redesign-20261207/f02-confirmation-readback-wiring.test.ts's own assertion)", () => {
    expect(computeVoiceRuntimeReadiness(baseInput)).toEqual({
      productionCapable: true,
      notCapableReason: undefined,
    });
  });

  it("OLD bug this reproduces: with every other native-route dependency configured, readiness claimed production-capable even though no confirmation-readback player exists -- a worker that could take calls but could never complete a single transactional confirmation reported itself ready", () => {
    // Before this task's fix, `hasConfirmationReadbackCapability` did not
    // exist as an input at all, so this exact combination -- the real
    // shape `main()` always builds in every environment today -- could
    // only ever produce `productionCapable: true`, matching the baseline
    // assertion above. The fix adds a way to tell it the truth:
    const dishonestLegacyShape = computeVoiceRuntimeReadiness(baseInput);
    expect(dishonestLegacyShape.productionCapable).toBe(true);
  });

  it("NEW behavior: explicitly reports not-ready with a clear reason when the native route is configured but confirmation-readback capability is unavailable", () => {
    const result = computeVoiceRuntimeReadiness({
      ...baseInput,
      hasConfirmationReadbackCapability: false,
    });
    expect(result.productionCapable).toBe(false);
    expect(result.notCapableReason).toMatch(/confirmation readback player/i);
    expect(result.notCapableReason).toMatch(/SD §6\.2/);
  });

  it("explicit true is equivalent to the default (no double negative / no accidental flip)", () => {
    expect(
      computeVoiceRuntimeReadiness({
        ...baseInput,
        hasConfirmationReadbackCapability: true,
      }),
    ).toEqual({ productionCapable: true, notCapableReason: undefined });
  });

  it("existing hosted-session-factory-missing reason is unaffected by the new flag defaulting true", () => {
    expect(
      computeVoiceRuntimeReadiness({
        ...baseInput,
        hasNativeDuplexSessionFactory: false,
      }),
    ).toEqual({
      productionCapable: false,
      notCapableReason:
        "Native voice route is enabled, but required hosted native session factory, PBX gateway, or Voice API client is not configured.",
    });
  });

  it("legacy (non-native-route) not-capable reason is unaffected", () => {
    expect(
      computeVoiceRuntimeReadiness({
        legacyCompositionCapable: false,
        legacyNotCapableReason: "twm_unconfigured",
        nativeRouteEnabled: false,
        hasNativeDuplexSessionFactory: false,
        hasPbxGateway: false,
        hasVoiceApiClient: false,
      }),
    ).toEqual({ productionCapable: false, notCapableReason: "twm_unconfigured" });
  });
});
