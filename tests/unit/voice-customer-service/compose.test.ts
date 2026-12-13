// VCS-COMPOSE-001: unit-level evidence for `compose_scoped_behavior` --
// exercises the real production composition function `main()` itself calls
// in apps/voice-media-worker/src/server.ts
// (`composeNativeVoiceDuplexSessionFactory`, imported from its own module so
// this fast unit test does not transitively load server.ts's unrelated
// S3/recording-adapter import chain), and guards the already completed
// dead-path removals (VOICE-LLM-REDESIGN-20261207 #3625) against
// regression. `createRuntimeHostedNativeVoiceAccess` (server.ts:70-123) is
// the env-var gate (`VOICE_NATIVE_ROUTE_ENABLED` +
// `VOICE_NATIVE_HOSTED_TRANSPORT_ENABLED` + a provider key) that produces
// the `hostedAccess` this test passes in directly; that gate itself is not
// re-exercised here -- it has no side-effect-light entry point separate
// from server.ts's own module scope.
import { existsSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { composeNativeVoiceDuplexSessionFactory } from "../../../apps/voice-media-worker/src/dialogue/dialogue-provider-composition";
import type { HostedNativeVoiceAccess } from "../../../apps/voice-media-worker/src/providers/native-voice/hosted-native-websocket";

const REPO_ROOT = path.resolve(__dirname, "../../..");

function fakeHostedAccess(): HostedNativeVoiceAccess {
  return {
    get expiresAt() {
      return Date.now() + 3_600_000;
    },
    signal: new AbortController().signal,
    allowsTarget: () => true,
  };
}

describe("VCS-COMPOSE-001 single formal native entry composition", () => {
  it("F01: a configured provider key plus a hosted access grant composes a defined native duplex session factory, with no injected test factory", () => {
    const env = { OPENAI_API_KEY: "sk-test-key" } as NodeJS.ProcessEnv;

    // Exactly the fallback apps/voice-media-worker/src/server.ts's `main()`
    // relies on: no `nativeVoiceTransportFactory`/`nativeVoiceDuplexSessionFactory`
    // option (never injected by a real `main()` invocation), so the factory
    // is built from `hostedAccess` alone.
    const factory = composeNativeVoiceDuplexSessionFactory({
      env,
      hostedAccess: fakeHostedAccess(),
    });
    expect(factory).toBeDefined();
  });

  it("F01: fails closed (undefined factory) when no hosted access grant and no injected transport factory are present, instead of silently falling back to a different route", () => {
    const env = { OPENAI_API_KEY: "sk-test-key" } as NodeJS.ProcessEnv;

    const factory = composeNativeVoiceDuplexSessionFactory({ env });
    expect(factory).toBeUndefined();
  });

  it("F01: fails closed when no provider key is configured, even with a hosted access grant present", () => {
    const env = {} as NodeJS.ProcessEnv;

    const factory = composeNativeVoiceDuplexSessionFactory({
      env,
      hostedAccess: fakeHostedAccess(),
    });
    expect(factory).toBeUndefined();
  });

  // Guards the dead-path removals VCS-COMPOSE-001's own task brief
  // enumerates (regex/intent routing, the retired operation-policy
  // classifier) against silent reintroduction as a second, informal route.
  it("does not reintroduce the retired regex/intent-routing classifier directory or VoiceOperationPolicyService", () => {
    expect(
      existsSync(
        path.join(
          REPO_ROOT,
          "apps/voice-media-worker/src/dialogue/intent-routing",
        ),
      ),
    ).toBe(false);
    expect(
      existsSync(
        path.join(
          REPO_ROOT,
          "apps/api/src/modules/voice-booking/voice-operation-policy.service.ts",
        ),
      ),
    ).toBe(false);
  });
});
