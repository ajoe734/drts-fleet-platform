import { existsSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  composeNativeVoiceDuplexSessionFactory,
  createRuntimeHostedNativeVoiceAccess,
} from "../../../apps/voice-media-worker/src/dialogue/dialogue-provider-composition";
import { VoiceMediaOutputFence } from "../../../apps/voice-media-worker/src/media/output-fence";
import { composeNativeVoiceRoute } from "../../../apps/voice-media-worker/src/server/native-voice-route";

const REPO_ROOT = path.resolve(__dirname, "../../..");

describe("VCS-COMPOSE-001 single formal native entry composition", () => {
  it.each(["test", "staging", "production"])(
    "uses the configured native duplex provider in %s without opening a transport",
    (DRTS_ENV) => {
      const env = {
        DRTS_ENV,
        VOICE_NATIVE_ROUTE_ENABLED: "true",
        VOICE_NATIVE_HOSTED_TRANSPORT_ENABLED: "true",
        OPENAI_API_KEY: "test-key",
      };
      const hostedAccess = createRuntimeHostedNativeVoiceAccess(
        env,
        new AbortController().signal,
      );
      expect(composeNativeVoiceRoute(env).enabled).toBe(true);
      const factory = composeNativeVoiceDuplexSessionFactory({
        env,
        ...(hostedAccess && { hostedAccess }),
      });
      const fence = new VoiceMediaOutputFence({
        sessionId: "call",
        scopeId: "scope",
        maxBufferedAudioMs: 500,
        sink: { write() {}, clear() {} },
      });
      const session = factory?.("call", fence);
      expect(session?.candidateId).toBe("openai_realtime");
      session?.terminate();
    },
  );

  it.each(["test", "staging", "production"])(
    "cannot compose a dialogue session without credentials in %s",
    (DRTS_ENV) => {
      const env = {
        DRTS_ENV,
        VOICE_NATIVE_ROUTE_ENABLED: "true",
        VOICE_NATIVE_HOSTED_TRANSPORT_ENABLED: "true",
      };
      // Strict deployments reject the route itself before session creation.
      expect(composeNativeVoiceRoute(env).enabled).toBe(DRTS_ENV === "test");
      expect(
        createRuntimeHostedNativeVoiceAccess(env, new AbortController().signal),
      ).toBeUndefined();
      expect(composeNativeVoiceDuplexSessionFactory({ env })).toBeUndefined();
    },
  );

  it("F01: fails closed (undefined factory) when no hosted access grant and no injected transport factory are present, instead of silently falling back to a different route", () => {
    const env = { OPENAI_API_KEY: "sk-test-key" } as NodeJS.ProcessEnv;

    const factory = composeNativeVoiceDuplexSessionFactory({ env });
    expect(factory).toBeUndefined();
  });

  it("F01: fails closed when no provider key is configured, even with a hosted access grant present", () => {
    const env = {} as NodeJS.ProcessEnv;

    const factory = composeNativeVoiceDuplexSessionFactory({
      env,
      hostedAccess: {
        expiresAt: Date.now() + 60_000,
        signal: new AbortController().signal,
        allowsTarget: () => true,
      },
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
