import { describe, expect, it } from "vitest";
import {
  composeHostedNativeVoiceAccessFromEnv,
  composeNativeVoiceDuplexSessionFactory,
} from "../../../apps/voice-media-worker/src/dialogue/dialogue-provider-composition";
import { VoiceMediaOutputFence } from "../../../apps/voice-media-worker/src/media/output-fence";
import { GeminiLiveDuplexSession } from "../../../apps/voice-media-worker/src/providers/native-voice/gemini-live-duplex-session";
import { OpenAiRealtimeDuplexSession } from "../../../apps/voice-media-worker/src/providers/native-voice/openai-realtime-duplex-session";

function makeFence() {
  return new VoiceMediaOutputFence({
    sessionId: "sess-1",
    scopeId: "scope-1",
    sink: { clear: () => {}, write: () => {} },
    maxBufferedAudioMs: 10_000,
    initialOwner: "ai",
    initialPrincipalId: "native_voice_provider",
  });
}

describe("VOICE-ARCH-COMPLETION-20261207: Worker Hosted Native Transport Composition", () => {
  it("fails closed (returns undefined) unless every live gate, auth ref, and provider credential is present", () => {
    const baseOpenAiEnv: NodeJS.ProcessEnv = {
      VOICE_NATIVE_ROUTE_ENABLED: "true",
      VOICE_NATIVE_LIVE_TRANSPORT_ENABLED: "true",
      VOICE_NATIVE_ACCOUNT_CAPABILITY_VERIFIED: "true",
      VOICE_NATIVE_LIVE_AUTH_REF: "AUTH-UV-LIVE-20261207-001",
      VOICE_NATIVE_PROVIDER: "openai_realtime",
      VOICE_NATIVE_REALTIME_API_KEY: "sk-live-secret",
    };

    expect(composeHostedNativeVoiceAccessFromEnv({})).toBeUndefined();
    expect(
      composeNativeVoiceDuplexSessionFactory({ env: baseOpenAiEnv }),
    ).toBeUndefined();
    expect(
      composeHostedNativeVoiceAccessFromEnv({
        ...baseOpenAiEnv,
        VOICE_NATIVE_ROUTE_ENABLED: "false",
      }),
    ).toBeUndefined();
    expect(
      composeHostedNativeVoiceAccessFromEnv({
        ...baseOpenAiEnv,
        VOICE_NATIVE_LIVE_TRANSPORT_ENABLED: "false",
      }),
    ).toBeUndefined();
    expect(
      composeHostedNativeVoiceAccessFromEnv({
        ...baseOpenAiEnv,
        VOICE_NATIVE_ACCOUNT_CAPABILITY_VERIFIED: "false",
      }),
    ).toBeUndefined();
    expect(
      composeHostedNativeVoiceAccessFromEnv({
        ...baseOpenAiEnv,
        VOICE_NATIVE_LIVE_AUTH_REF: "INVALID-REF",
      }),
    ).toBeUndefined();
    expect(
      composeHostedNativeVoiceAccessFromEnv({
        ...baseOpenAiEnv,
        VOICE_NATIVE_REALTIME_API_KEY: "",
      }),
    ).toBeUndefined();
  });

  it("composes pinned OpenAI Realtime hostedAccess and OpenAiRealtimeDuplexSession when all gates pass", () => {
    const env: NodeJS.ProcessEnv = {
      VOICE_NATIVE_ROUTE_ENABLED: "true",
      VOICE_NATIVE_LIVE_TRANSPORT_ENABLED: "true",
      VOICE_NATIVE_ACCOUNT_CAPABILITY_VERIFIED: "true",
      VOICE_NATIVE_LIVE_AUTH_REF: "AUTH-UV-LIVE-20261207-001",
      VOICE_NATIVE_PROVIDER: "openai_realtime",
      VOICE_NATIVE_REALTIME_API_KEY: "sk-live-secret",
    };

    const hostedAccess = composeHostedNativeVoiceAccessFromEnv(env, {
      nowMs: 1_700_000_000_000,
    });
    expect(hostedAccess).toBeDefined();
    if (!hostedAccess) throw new Error("Expected hostedAccess");
    expect(hostedAccess.expiresAt).toBe(1_700_003_600_000);
    expect(
      hostedAccess?.allowsTarget({
        provider: "openai",
        modelId: "gpt-realtime",
      }),
    ).toBe(true);
    expect(
      hostedAccess?.allowsTarget({
        provider: "openai",
        modelId: "gpt-4o-realtime-preview-2024-12-17",
      }),
    ).toBe(false);
    expect(
      hostedAccess?.allowsTarget({
        provider: "gemini_vertex",
        modelId: "gemini-live-2.5-flash",
        project: "drts-dev-devcc-20260825",
        location: "us-central1",
        apiVersion: "v1beta1",
      }),
    ).toBe(false);

    const sessionFactory = composeNativeVoiceDuplexSessionFactory({
      env,
      hostedAccess,
    });
    expect(sessionFactory).toBeDefined();
    const session = sessionFactory!("sess-1", makeFence());
    expect(session).toBeInstanceOf(OpenAiRealtimeDuplexSession);
  });

  it("composes pinned Gemini Vertex hostedAccess and GeminiLiveDuplexSession when all gates pass", () => {
    const env: NodeJS.ProcessEnv = {
      VOICE_NATIVE_ROUTE_ENABLED: "true",
      VOICE_NATIVE_LIVE_TRANSPORT_ENABLED: "true",
      VOICE_NATIVE_ACCOUNT_CAPABILITY_VERIFIED: "true",
      VOICE_NATIVE_LIVE_AUTH_REF: "AUTH-UV-LIVE-20261207-002",
      VOICE_NATIVE_PROVIDER: "gemini_live",
      VOICE_NATIVE_GEMINI_MODEL_ID: "gemini-live-2.5-flash",
      VOICE_NATIVE_GEMINI_PROJECT: "drts-dev-devcc-20260825",
      VOICE_NATIVE_GEMINI_LOCATION: "us-central1",
      VOICE_NATIVE_GEMINI_ACCESS_TOKEN: "ya29.test-token",
    };

    const hostedAccess = composeHostedNativeVoiceAccessFromEnv(env);
    expect(hostedAccess).toBeDefined();
    if (!hostedAccess) throw new Error("Expected hostedAccess");
    expect(
      hostedAccess.allowsTarget({
        provider: "gemini_vertex",
        modelId: "gemini-live-2.5-flash",
        project: "drts-dev-devcc-20260825",
        location: "us-central1",
        apiVersion: "v1beta1",
      }),
    ).toBe(true);
    expect(
      hostedAccess?.allowsTarget({
        provider: "gemini_vertex",
        modelId: "gemini-live-2.5-flash",
        project: "other-project-123",
        location: "us-central1",
        apiVersion: "v1beta1",
      }),
    ).toBe(false);

    const sessionFactory = composeNativeVoiceDuplexSessionFactory({
      env,
      hostedAccess,
    });
    expect(sessionFactory).toBeDefined();
    const session = sessionFactory!("sess-2", makeFence());
    expect(session).toBeInstanceOf(GeminiLiveDuplexSession);
  });
});
